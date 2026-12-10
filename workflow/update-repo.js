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
        if (!['soft', 'hard', 'stash'].includes(checkout)) throw new Error('Checkout mode must be soft, hard or stash');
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
                if (ref !== undefined && (typeof ref !== 'string' || !ref || ref.startsWith('-') || /[:*]/.test(ref))) throw new Error(`Invalid ref for ${name}`);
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

    stashChanges({ target }) {
        if (!this.git(['status', '--porcelain', '--untracked-files=normal'], target)) return;
        const head = this.git(['rev-parse', 'HEAD'], target);
        const branch = this.git(['branch', '--show-current'], target);
        const original = branch ? branch + ' (' + head + ')' : head;
        const latest = () => this.git(['stash', 'list', '-1', '--format=%H'], target);
        const before = latest();
        // Git may create the stash and then fail to clean the working tree.
        let saved;
        try {
            this.git(['stash', 'push', '--include-untracked', '-m', 'init:update from ' + original], target);
        } finally {
            saved = latest();
            if (saved && saved !== before) {
                console.log(`Saved local changes in ${target} from ${original} as stash@{0} (${saved})`);
                console.log(`After returning to the original checkout, run git stash apply --index ${saved} in that repository.`);
            }
        }
        if (!saved || saved === before || this.git(['status', '--porcelain', '--untracked-files=normal'], target)) {
            throw new Error('Could not safely stash all changes. Check git status and git stash list in ' + target);
        }
    }

    checkUpdate(entry) {
        if (!fs.existsSync(path.join(entry.target, '.git'))) return `Preserving non-Git directory: ${entry.target}`;
        if (this.checkout === 'stash') {
            const gitDir = this.git(['rev-parse', '--absolute-git-dir'], entry.target);
            const operations = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer'];
            if (operations.some(name => fs.existsSync(path.join(gitDir, name)))) {
                return 'Finish the in-progress Git operation before updating ' + entry.target;
            }
        } else if (this.git(['status', '--porcelain', '--untracked-files=all'], entry.target)) {
            return `Local changes found; preserve or commit them before updating: ${entry.target}`;
        }
        let origin;
        try {
            origin = this.git(['config', '--get', 'remote.origin.url'], entry.target);
        } catch (error) {
            if (this.checkout !== 'soft') throw error;
            return `Cannot read origin; preserving repository: ${entry.target}`;
        }
        const repository = githubRepository(entry.repo)?.toLowerCase();
        if (origin !== entry.repo && (!repository || repository !== githubRepository(origin)?.toLowerCase())) {
            return `Origin differs from repo.json; preserving custom repository: ${entry.target}`;
        }
        if (this.checkout === 'soft') {
            const branch = this.git(['branch', '--show-current'], entry.target);
            const managed = entry.tag
                ? !branch && Boolean(this.git(['for-each-ref', '--points-at=HEAD', '--format=%(refname)', 'refs/tags', 'refs/cocos/repo-tags'], entry.target))
                : entry.branch && branch === entry.branch;
            if (!managed) return `Preserving checkout at ${entry.target}. Run npm run init -- --checkout=hard to switch to the configured ref.`;
        }
        return undefined;
    }

    fetchRef(entry, refspecs) {
        const fetch = remote => this.git(['fetch', '--no-tags', remote, ...refspecs], entry.target);
        try {
            fetch('origin');
        } catch (error) {
            const origin = this.git(['config', '--get', 'remote.origin.url'], entry.target);
            const repository = githubRepository(origin);
            const fallback = this.cloneUrl(entry);
            if (!repository || origin === fallback || githubRepository(fallback)?.toLowerCase() !== repository.toLowerCase()) throw error;
            console.warn(`Fetch from origin failed in ${entry.target}; retrying with the configured URL for the same GitHub repository.`);
            fetch(fallback);
        }
    }

    async run({ entries = this.readRepoConfig(), verifyEngineExternal = false } = {}) {
        const engine = entries.find(entry => entry.name === 'engine');
        if (engine && path.relative(engine.target, resolveEnginePath(this.rootDir)) !== '') {
            throw new Error('A custom enginePath is configured. Manage that engine separately; fetch:engine/update:repos only manage repo.json destinations.');
        }
        const external = verifyEngineExternal ? entries.find(entry => entry.name === 'external') : undefined;
        if (verifyEngineExternal && (!engine || !external || path.relative(path.join(engine.target, 'native/external'), external.target))) {
            throw new Error('Release requires repo.json to select Engine and its native/external dependency together.');
        }
        // Preflight every existing repository before any fetch or checkout.
        const blocked = [];
        if (this.update) {
            for (const entry of entries) {
                if (!fs.existsSync(entry.target)) continue;
                const reason = this.checkUpdate(entry);
                if (!reason) continue;
                if (this.checkout !== 'soft') throw new Error(reason);
                console.log(reason);
                blocked.push(entry.target);
            }
            if (this.checkout === 'stash') {
                // Validate all origins first, then save nested repositories before their parents.
                for (const entry of [...entries].reverse()) {
                    if (fs.existsSync(entry.target)) this.stashChanges(entry);
                }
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
            if (entry === external) {
                // Read the declaration after selecting the Engine checkout and before updating external.
                const file = path.join(engine.target, 'native/external-config.json');
                const { from } = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
                const repository = githubRepository(entry.repo)?.toLowerCase();
                if (from?.type !== 'github' || !repository || repository !== `${from.owner}/${from.name}`.toLowerCase()
                    || !entry.tag || entry.tag !== from.checkout) {
                    throw new Error('repo.json external must match the selected Engine native/external-config.json repository and tag.');
                }
            }
            if (fs.existsSync(entry.target)) {
                if (!this.update) {
                    console.log(`Preserving existing directory: ${entry.target}`);
                    preserved.push(entry.target);
                    continue;
                }
                if (entry.tag) {
                    const tag = `refs/tags/${entry.tag}`;
                    const tracked = `refs/cocos/repo-tags/${entry.tag}`;
                    const refs = [`+${tag}:${tracked}`];
                    // Publish a newly discovered tag locally, but preserve an existing tag if upstream moves it.
                    const local = this.git(['for-each-ref', '--format=%(refname)', tag], entry.target);
                    if (!local.split(/\r?\n/).includes(tag)) refs.push(`${tag}:${tag}`);
                    this.fetchRef(entry, refs);
                    this.git(['checkout', '--detach', tracked], entry.target);
                } else {
                    const branch = entry.branch || this.git(['symbolic-ref', '--short', 'HEAD'], entry.target);
                    this.fetchRef(entry, [`+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
                    this.git(['checkout', branch], entry.target);
                    this.git(['merge', '--ff-only', `refs/remotes/origin/${branch}`], entry.target);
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
        const { values } = parseArgs({ options: { update: { type: 'boolean' }, protocol: { type: 'string' },
            'verify-engine-external': { type: 'boolean' } } });
        await new UpdateRepo({ update: values.update, protocol: values.protocol }).run({ verifyEngineExternal: values['verify-engine-external'] });
    })().catch(error => { console.error(error.message); process.exitCode = 1; });
}
module.exports = UpdateRepo;
