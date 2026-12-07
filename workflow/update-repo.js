const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { parseArgs } = require('node:util');
const { resolveEnginePath } = require('./engine-path');

function isWithin(root, target) {
    const relative = path.relative(root, target);
    return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function githubRepository(remote) {
    const match = /^(?:https:\/\/github\.com(?::443)?\/|ssh:\/\/git@github\.com(?::22)?\/|git@github\.com:)([a-z0-9-]+)\/([\w.-]+)\/?$/i.exec(remote ?? '');
    if (!match) return undefined;
    return `${match[1]}/${match[2].replace(/\.git$/i, '')}`;
}

/** Explicit source acquisition. Existing SDKs and local source changes are preserved. */
class UpdateRepo {
    constructor({ rootDir = path.resolve(__dirname, '..'), update = false, checkout = 'hard', protocol, exec = execFileSync } = {}) {
        if (!['soft', 'hard'].includes(checkout)) throw new Error('Checkout mode must be soft or hard');
        if (protocol !== undefined && !['git', 'https'].includes(protocol)) throw new Error('Protocol must be git or https');
        this.rootDir = fs.realpathSync(rootDir);
        this.update = update;
        this.checkout = checkout;
        this.protocol = protocol;
        this.exec = exec;
    }

    git(args, cwd) {
        return this.exec('git', args, { cwd, shell: false, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
    }

    readRepoConfig() {
        const config = JSON.parse(fs.readFileSync(path.join(this.rootDir, 'repo.json'), 'utf8').replace(/^\uFEFF/, ''));
        if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('repo.json must contain an object');
        return Object.entries(config).map(([name, entry]) => {
            if (!entry || typeof entry.repo !== 'string' || !entry.repo || typeof entry.dist !== 'string' || !entry.dist) throw new Error(`Invalid repository configuration: ${name}`);
            if (entry.tag && entry.branch) throw new Error(`Specify either tag or branch for ${name}`);
            for (const ref of [entry.tag, entry.branch]) {
                if (ref !== undefined && (typeof ref !== 'string' || !ref || ref.startsWith('-'))) throw new Error(`Invalid ref for ${name}`);
            }
            const target = path.resolve(this.rootDir, entry.dist);
            if (!isWithin(this.rootDir, target) || path.relative(this.rootDir, target).split(path.sep).some(part => part.toLowerCase() === '.git')) throw new Error(`Repository destination must stay inside the CLI root: ${entry.dist}`);
            let ancestor = target;
            while (!fs.existsSync(ancestor)) ancestor = path.dirname(ancestor);
            const real = fs.realpathSync(ancestor);
            if (real !== this.rootDir && !isWithin(this.rootDir, real)) throw new Error(`Repository destination escapes through a link: ${entry.dist}`);
            return { name, ...entry, target };
        }).sort((a, b) => a.target.length - b.target.length);
    }

    cloneUrl(entry) {
        if (!this.protocol) return entry.repo;
        const repository = githubRepository(entry.repo);
        if (!repository) throw new Error(`Cannot select a GitHub protocol for ${entry.name} in repo.json`);
        const prefix = this.protocol === 'git' ? 'git@github.com:' : 'https://github.com/';
        return `${prefix}${repository}.git`;
    }

    checkUpdate(entry) {
        if (!fs.existsSync(path.join(entry.target, '.git'))) return `Preserving non-Git directory: ${entry.target}`;
        if (this.git(['status', '--porcelain', '--untracked-files=all'], entry.target)) {
            return `Local changes found; preserve or commit them before updating: ${entry.target}`;
        }
        let origin;
        try {
            origin = this.git(['config', '--get', 'remote.origin.url'], entry.target);
        } catch (error) {
            if (this.checkout === 'hard') throw error;
            return `Cannot read origin; preserving repository: ${entry.target}`;
        }
        const repository = githubRepository(entry.repo)?.toLowerCase();
        if (origin !== entry.repo && (!repository || repository !== githubRepository(origin)?.toLowerCase())) {
            return `Origin differs from repo.json; preserving custom repository: ${entry.target}`;
        }
        if (this.checkout === 'soft') {
            const branch = this.git(['branch', '--show-current'], entry.target);
            const managed = entry.tag
                ? !branch && Boolean(this.git(['tag', '--points-at', 'HEAD'], entry.target))
                : entry.branch && branch === entry.branch;
            if (!managed) return `Preserving checkout at ${entry.target}. Run npm run init -- --checkout=hard to switch to the configured ref.`;
        }
        return undefined;
    }

    async run({ entries = this.readRepoConfig() } = {}) {
        const engine = entries.find(entry => entry.name === 'engine');
        if (engine && path.relative(engine.target, resolveEnginePath(this.rootDir)) !== '') {
            throw new Error('A custom enginePath is configured. Manage that engine separately; fetch:engine/update:repos only manage repo.json destinations.');
        }
        // Preflight every existing repository before any fetch or checkout.
        const blocked = [];
        if (this.update) {
            for (const entry of entries) {
                if (!fs.existsSync(entry.target)) continue;
                const reason = this.checkUpdate(entry);
                if (!reason) continue;
                if (this.checkout === 'hard') throw new Error(reason);
                console.log(reason);
                blocked.push(entry.target);
            }
        }
        const preserved = [];
        const synchronized = new Set();
        for (const entry of entries) {
            if (preserved.some(parent => isWithin(parent, entry.target))) continue;
            if (blocked.some(target => target === entry.target || isWithin(entry.target, target))) {
                preserved.push(entry.target);
                continue;
            }
            if (fs.existsSync(entry.target)) {
                if (!this.update) {
                    console.log(`Preserving existing directory: ${entry.target}`);
                    preserved.push(entry.target);
                    continue;
                }
                if (entry.tag) {
                    const tagRef = `refs/tags/${entry.tag}`;
                    this.git(['check-ref-format', tagRef], entry.target);
                    // Follow a moved release tag without replacing unrelated local tags.
                    const force = this.checkout === 'hard' ? '+' : '';
                    this.git(['fetch', '--no-tags', 'origin', `${force}${tagRef}:${tagRef}`], entry.target);
                    this.git(['checkout', '--detach', tagRef], entry.target);
                } else {
                    const branch = entry.branch || this.git(['symbolic-ref', '--short', 'HEAD'], entry.target);
                    const branchRef = `refs/heads/${branch}`;
                    const remoteRef = `refs/remotes/origin/${branch}`;
                    this.git(['check-ref-format', branchRef], entry.target);
                    this.git(['fetch', '--no-tags', 'origin', `+${branchRef}:${remoteRef}`], entry.target);
                    const localRef = this.git(['for-each-ref', '--format=%(refname)', branchRef], entry.target);
                    if (localRef === branchRef) {
                        this.git(['checkout', branch], entry.target);
                        this.git(['merge', '--ff-only', remoteRef], entry.target);
                    } else {
                        this.git(['checkout', '-b', branch, remoteRef], entry.target);
                    }
                    if (this.checkout === 'hard' && this.git(['rev-parse', 'HEAD'], entry.target) !== this.git(['rev-parse', remoteRef], entry.target)) {
                        throw new Error(`Local branch "${branch}" is ahead of origin; preserve or publish its commits before updating: ${entry.target}`);
                    }
                }
            } else {
                fs.mkdirSync(path.dirname(entry.target), { recursive: true });
                const ref = entry.tag || entry.branch;
                this.git(['clone', ...(ref ? ['--branch', ref] : []), ...(entry.tag ? ['--depth', '1'] : []), '--', this.cloneUrl(entry), entry.target], this.rootDir);
                if (entry.tag && this.git(['branch', '--show-current'], entry.target)) {
                    // A same-named remote branch can take precedence over the configured tag during clone.
                    const tagRef = `refs/tags/${entry.tag}`;
                    this.git(['fetch', '--depth', '1', 'origin', `${tagRef}:${tagRef}`], entry.target);
                    this.git(['checkout', '--detach', tagRef], entry.target);
                }
            }
            synchronized.add(entry.name);
        }
        return synchronized;
    }
}

if (require.main === module) {
    (async () => {
        const { values } = parseArgs({ options: { update: { type: 'boolean' }, protocol: { type: 'string' } } });
        await new UpdateRepo({ update: values.update, protocol: values.protocol }).run();
    })().catch(error => { console.error(error.message); process.exitCode = 1; });
}
module.exports = UpdateRepo;
