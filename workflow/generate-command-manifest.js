/**
 * 生成入口用的命令清单 dist/entry/commands.json。
 *
 * npm 只装命令入口时，入口靠这份清单认命令和参数、显示帮助，并且知道每个命令由哪个能力包提供、要先装哪个组件。
 * 清单从编译好的命令类里读出来，所以排在编译之后（npm run build 已经包含这一步）；它是编译产物，不提交。
 *
 * 用法：
 *   node workflow/generate-command-manifest.js           写 dist/entry/commands.json
 *   node workflow/generate-command-manifest.js --check   和已有的不一致就失败
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const OUTPUT = path.join(ROOT, 'dist', 'entry', 'commands.json');

function describeOption(option) {
    const result = { flags: option.flags, description: option.description };
    if (option.defaultValue !== undefined) result.defaultValue = option.defaultValue;
    if (option.mandatory) result.mandatory = true;
    return result;
}

function describeCommand(command, pack) {
    return {
        name: command.name(),
        pack,
        description: command.description(),
        aliases: command.aliases(),
        // Commander 11 exposes setters only. Record overrides, leaving ordinary commands strict.
        ...(command._allowUnknownOption ? { allowUnknownOption: true } : {}),
        ...(command._hasHelpOption === false ? { helpOption: false } : {}),
        arguments: command.registeredArguments.map(argument => {
            const name = `${argument.name()}${argument.variadic ? '...' : ''}`;
            return argument.required ? `<${name}>` : `[${name}]`;
        }).join(' '),
        options: command.options.map(describeOption),
        commands: command.commands.map(child => describeCommand(child, pack)),
    };
}

function generateCommandManifest(root = ROOT) {
    const programModule = path.join(root, 'dist', 'commands', 'program.js');
    if (!fs.existsSync(programModule)) throw new Error(`Missing ${programModule}. Build the CLI before generating the command manifest.`);
    const { program, owners } = require(programModule).createProgram();
    return {
        schemaVersion: 1,
        program: {
            name: program.name(),
            description: program.description(),
            options: program.options.filter(option => option.long !== '--version').map(describeOption),
        },
        commands: program.commands.map(command => {
            const pack = owners.get(command);
            if (!pack) throw new Error(`Command ${command.name()} is not provided by any pack`);
            return describeCommand(command, pack);
        }),
    };
}

const serialize = manifest => `${JSON.stringify(manifest, null, 4)}\n`;

function main() {
    const text = serialize(generateCommandManifest());
    if (process.argv.includes('--check')) {
        if (!fs.existsSync(OUTPUT) || fs.readFileSync(OUTPUT, 'utf8') !== text) {
            console.error(`${path.relative(ROOT, OUTPUT)} is missing or out of date. Run: npm run generate:commands`);
            process.exitCode = 1;
        }
        return;
    }
    fs.writeFileSync(OUTPUT, text);
    console.log(`Wrote ${path.relative(ROOT, OUTPUT)}`);
}

if (require.main === module) main();
module.exports = { generateCommandManifest, serialize, OUTPUT };
