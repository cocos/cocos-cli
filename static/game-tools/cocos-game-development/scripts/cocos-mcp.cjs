#!/usr/bin/env node
'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createRequire } = require('node:module');
const { parseArgs } = require('node:util');

const usage = `node cocos-mcp.cjs (--url http://127.0.0.1:PORT/mcp | --project GAME --sdk-root SDK) [--sdk-root SDK] COMMAND
  list                     Print all registered tool names as a JSON array
  schema TOOL              Print the complete registered tool definition
  call TOOL                Invoke once; arguments default to {}
    --args '{"key":"value"}' | --args-file FILE | --args @FILE
  --timeout-ms N           Per-request timeout in milliseconds (default 60000)

Use the SDK root containing node_modules/@modelcontextprotocol/sdk, or install that
package in the current project for --url. Project discovery requires a ready
backend from the selected Cocos SDK. This command never starts a backend.`;

class CliError extends Error {}

function commandLine(argv) {
    let parsed;
    try {
        parsed = parseArgs({ args: argv, allowPositionals: true, options: {
            url: { type: 'string' }, project: { type: 'string' }, 'sdk-root': { type: 'string' },
            args: { type: 'string' }, 'args-file': { type: 'string' }, 'timeout-ms': { type: 'string' },
            help: { type: 'boolean', short: 'h' },
        } });
    } catch { throw new CliError('Invalid option. See --help.'); }
    const { values, positionals } = parsed;
    if (values.help) return { help: true };
    const [command, tool] = positionals;
    if (!['list', 'schema', 'call'].includes(command) || positionals.length !== (command === 'list' ? 1 : 2)
        || (tool !== undefined && !/^[\w.-]{1,128}$/.test(tool))) {
        throw new CliError('Expected list, schema TOOL, or call TOOL. See --help.');
    }
    if (Boolean(values.url) === Boolean(values.project) || (values.project && !values['sdk-root'])) {
        throw new CliError('Specify --url, or --project together with --sdk-root.');
    }
    if ((values.args !== undefined && values['args-file'] !== undefined)
        || (command !== 'call' && (values.args !== undefined || values['args-file'] !== undefined))) {
        throw new CliError('Use one argument source with call only.');
    }
    const timeout = Number(values['timeout-ms'] ?? 60000);
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2147483647) {
        throw new CliError('--timeout-ms must be a positive 32-bit integer.');
    }
    return { command, tool, values, timeout };
}

function endpoint(value) {
    // Validate the literal authority before URL normalization (no numeric aliases,
    // userinfo, query tokens or alternate paths). Pin localhost to IPv4 loopback.
    if (typeof value !== 'string' || value.trim() !== value
        || !/^http:\/\/(?:127\.0\.0\.1|localhost)(?::[0-9]{1,5})?(?:\/(?:mcp\/?)?)?$/.test(value)) {
        throw new CliError('Expected an HTTP loopback MCP URL such as http://127.0.0.1:9527/mcp.');
    }
    let url;
    try { url = new URL(value); } catch { throw new CliError('Invalid MCP port.'); }
    if (url.port === '0') throw new CliError('Invalid MCP port.');
    url.hostname = '127.0.0.1';
    url.pathname = '/mcp';
    return url;
}

async function argumentsFor(values) {
    let text = values.args ?? '{}';
    const file = values['args-file'] ?? (text.startsWith('@') ? text.slice(1) : undefined);
    if (file !== undefined) {
        try { text = await fs.readFile(file, 'utf8'); }
        catch { throw new CliError('Cannot read the arguments file.'); }
    }
    let args;
    try { args = JSON.parse(text.replace(/^\uFEFF/, '')); }
    catch { throw new CliError('Tool arguments must be a JSON object.'); }
    if (!args || Array.isArray(args) || typeof args !== 'object') throw new CliError('Tool arguments must be a JSON object.');
    return args;
}

async function toolsFrom(client, options) {
    const tools = new Map();
    const cursors = new Set();
    let cursor;
    do {
        const page = await client.listTools(cursor === undefined ? {} : { cursor }, options);
        for (const tool of page.tools) {
            if (tools.has(tool.name)) throw new CliError('MCP returned a duplicate tool name.');
            tools.set(tool.name, tool);
        }
        cursor = page.nextCursor;
        if (cursor !== undefined) {
            if (!cursor || cursors.has(cursor)) throw new CliError('MCP returned an invalid pagination cursor.');
            cursors.add(cursor);
        }
    } while (cursor !== undefined);
    return tools;
}

function callValue(response) {
    let payload = response.structuredContent;
    if (payload === undefined && response.content?.length === 1 && response.content[0].type === 'text') {
        const text = response.content[0].text;
        try { payload = JSON.parse(text); } catch { payload = text; }
    }
    const value = payload && typeof payload === 'object' && Object.hasOwn(payload, 'result') ? payload.result : payload;
    const code = value?.code;
    if (response.isError || (typeof code === 'number' && code >= 400) || value?.success === false) {
        // Server diagnostics can include the full arguments or headers.
        throw new CliError(`Tool reported failure${Number.isInteger(code) ? ' (Cocos code ' + code + ')' : ''}. Check the tool schema and local backend logs.`);
    }
    return value === undefined ? response.content : value;
}

async function withMcp(values, timeout, use) {
    if (process.env.NODE_USE_ENV_PROXY === '1' || /(?:^|\s)--use-env-proxy(?:\s|$)/.test(
        [process.env.NODE_OPTIONS ?? '', ...process.execArgv].join(' '))) {
        throw new CliError('Disable the Node environment proxy for this local-only client.');
    }
    let url = values.url ? endpoint(values.url) : undefined;
    const params = values.args !== undefined || values['args-file'] !== undefined ? await argumentsFor(values) : {};
    const sdkRoot = path.resolve(values['sdk-root'] ?? process.cwd());
    const loader = createRequire(path.join(sdkRoot, 'package.json'));
    let Client, StreamableHTTPClientTransport;
    try {
        ({ Client } = loader('@modelcontextprotocol/sdk/client/index.js'));
        ({ StreamableHTTPClientTransport } = loader('@modelcontextprotocol/sdk/client/streamableHttp.js'));
    } catch { throw new CliError('Cannot load @modelcontextprotocol/sdk. Use --sdk-root or install it in the current project.'); }
    if (values.project) {
        let backend;
        try {
            const { discoverProjectBackend } = loader('./dist/lib/project/project.js');
            backend = await discoverProjectBackend(path.resolve(values.project));
        } catch { throw new CliError('SDK project discovery failed. Check the owning backend or specify its --url.'); }
        if (backend?.state !== 'ready' || !backend.mcpUrl) {
            throw new CliError('The selected project has no ready MCP backend.');
        }
        url = endpoint(backend.mcpUrl);
    }
    const client = new Client({ name: 'cocos-game-development', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(url, {
        requestInit: { redirect: 'error', credentials: 'omit' },
        fetch: (target, init) => {
            if (String(target) !== url.href) throw new CliError('Refused a non-endpoint request.');
            return fetch(url, { ...init, redirect: 'error', credentials: 'omit' });
        },
    });
    const options = { timeout };
    try {
        await client.connect(transport, options);
        return await use({
            call: async (name, args = params) => callValue(await client.callTool({ name, arguments: args }, undefined, options)),
            list: () => toolsFrom(client, options),
        });
    } finally {
        await client.close();
    }
}

function redact(key, value) {
    return /^(?:authorization|password|secret|token|cookie|set-cookie|(?:access|refresh|session)[_-]?token|api[_-]?key|client[_-]?secret|private[_-]?key)$/i.test(key)
        ? '[redacted]' : value;
}

async function main(argv) {
    const { command, tool, timeout, values, help } = commandLine(argv);
    if (help) { console.log(usage); return; }
    await withMcp(values, timeout, async ({ call, list }) => {
        let output;
        if (command === 'call') {
            output = await call(tool);
        } else {
            const tools = await list();
            output = command === 'list' ? [...tools.keys()].sort() : tools.get(tool);
            if (output === undefined) throw new CliError('Tool is not registered. Run list for this backend.');
        }
        console.log(JSON.stringify(output, command === 'call' ? redact : undefined, 2));
    });
}

module.exports = { withMcp, CliError, redact };

if (require.main === module) {
    main(process.argv.slice(2)).catch((error) => {
        const code = Number.isSafeInteger(error?.code) ? ` (${error.code})` : '';
        console.error(error instanceof CliError ? error.message : `MCP request failed${code}. Check the local backend and its logs.`);
        process.exitCode = 1;
    });
}
