const { ProcessRPC } = require('../../../../../dist/core/scene/process-rpc');

class NodeService {
    async failReopen(kind) {
        const code = 'SAVE_AS_REOPEN_REFUSED';
        const errorDetails = {
            code, targetUuid: 'dest', targetUrl: 'db://assets/B.tscene',
            sourceUuid: 'src', sourceBound: true, causeCode: 'STALE_SNAPSHOT',
        };
        if (kind === 'absent') throw Object.assign(new Error('no details'), { code });
        if (kind === 'oversized') errorDetails.extra = 'x'.repeat(16 * 1024);
        if (kind === 'cycle') errorDetails.extra = errorDetails;
        if (kind === 'bigint') errorDetails.extra = 1n;
        throw Object.assign(new Error('B was written but reopen refused'), { code, errorDetails });
    }

    async createNode(name) {
        return `Node:${name}`;
    }

    async longTask() {
        // 延迟500ms，用于测试timeout
        return new Promise((resolve) => setTimeout(() => resolve('done'), 500));
    }

    async ping() {
        return 'pong';
    }

    async addReferenceImage(path) {
        const dataUrl = await rpc.request('referenceImageFiles', 'readDataUrl', [path]);
        return { path, dataUrl };
    }
}

const rpc = new ProcessRPC();
rpc.attach({
    send: (msg) => process.send(msg),
    on: (event, cb) => process.on(event, cb),
    process,
});

const nodeService = new NodeService();

// 注册对象实例
rpc.register({
    node: nodeService,
    scene: {
        async loadScene(id) {
            return id === 'Level01';
        },
        async addReferenceImage(path) {
            return nodeService.addReferenceImage(path);
        },
    }
});
