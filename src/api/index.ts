import type { EngineApi } from '../api/engine/engine';
import type { ProjectApi } from '../api/project/project';
import type { AssetsApi } from '../api/assets/assets';
import type { BuilderApi } from '../api/builder/builder';
import type { ConfigurationApi } from '../api/configuration/configuration';
import type { SceneApi } from '../api/scene/scene';
import type { SystemApi } from '../api/system/system';
import { SchemaProjectPath, SchemaPort, SchemaProjectType, TProjectPath, TPort, TProjectType } from './schema';
import { param } from './decorator/decorator';
import type { TPlatform, TBuildOption, TPlatformCanMake, TBuildDest, TUploadAccessToken } from './builder/schema';
import { importPackModule } from '../core/packs';

export class CocosAPI {
    private launcher?: import('../core/launcher').default;
    public scene!: SceneApi;
    public engine!: EngineApi;
    public project!: ProjectApi;
    public assets!: AssetsApi;
    public builder!: BuilderApi;
    public configuration!: ConfigurationApi;
    public system!: SystemApi;

    static async create() {
        const api = new CocosAPI();
        await api._init();
        return api;
    }

    private constructor() {

    }

    /**
     * 初始化 API 实例，主要是为了实现按需加载
     */
    private async _init() {
        // 创建的先后决定 MCP 工具的登记顺序，不要调整
        const { SceneApi } = await importPackModule<typeof import('../api/scene/scene')>('scene', 'api/scene/scene');
        this.scene = new SceneApi();
        const { EngineApi } = await importPackModule<typeof import('../api/engine/engine')>('engine', 'api/engine/engine');
        this.engine = new EngineApi();
        const { ProjectApi } = await import('../api/project/project');
        this.project = new ProjectApi();
        const { AssetsApi } = await importPackModule<typeof import('../api/assets/assets')>('asset-pipeline', 'api/assets/assets');
        this.assets = new AssetsApi();
        const { BuilderApi } = await importPackModule<typeof import('../api/builder/builder')>('builder-common', 'api/builder/builder');
        this.builder = new BuilderApi();
        const { ConfigurationApi } = await import('../api/configuration/configuration');
        this.configuration = new ConfigurationApi();
        // 文件编辑的工具排在系统工具前面
        const { FileEditorApi } = await importPackModule<typeof import('../api/system/file-editor')>('asset-pipeline', 'api/system/file-editor');
        const { SystemApi } = await import('../api/system/system');
        this.system = new SystemApi(new FileEditorApi());
    }

    /**
     * 启动 MCP 服务器
     * @param projectPath 
     * @param port 
     */
    public startupMcpServer(@param(SchemaProjectPath) projectPath: TProjectPath, @param(SchemaPort) port?: TPort) {
        return this.startup(projectPath, port);
    }

    /**
     * 启动工程
     */
    public async startup(@param(SchemaProjectPath) projectPath: TProjectPath, @param(SchemaPort) port?: TPort, options: { allowedOrigins?: string[]; publishReady?: boolean; sceneWorker?: string; sceneIdleMs?: number | string; sharedSession?: boolean } = {}) {
        const { default: Launcher } = await import('../core/launcher');
        const launcher = new Launcher(projectPath);
        await launcher.startup(port, options);
        this.launcher = launcher;
    }

    public async close(): Promise<void> { await this.launcher?.close(); this.launcher = undefined; }

    /**
     * 命令行创建入口
     * 创建一个项目
     * @param projectPath 
     * @param type 
     */
    public static async createProject(
        @param(SchemaProjectPath) projectPath: TProjectPath,
        @param(SchemaProjectType) type: TProjectType,
        sceneFormat?: 'text' | 'json',
    ) {
        const { projectManager } = await import('../core/project-manager');
        return await projectManager.create(projectPath, type, undefined, sceneFormat);
    }

    /**
     * 命令行构建入口
     * @param platform 
     * @param options 
     */
    public static async buildProject(projectPath: string, platform: TPlatform, options: TBuildOption) {
        const { default: Launcher } = await import('../core/launcher');
        const launcher = new Launcher(projectPath);
        try { return await launcher.build(platform, options as any); }
        finally { await launcher.close(); }
    }

    /**
     * 命令行打包入口
     * @param platform 
     * @param dest 
     */
    public static async makeProject(platform: TPlatformCanMake, dest: TBuildDest) {
        const { default: Launcher } = await import('../core/launcher');
        return await Launcher.make(platform, dest);
    }

    /**
     * 命令行运行入口
     * @param platform 
     * @param dest 
     */
    public static async runProject(platform: TPlatform, dest: TBuildDest) {
        const { default: Launcher } = await import('../core/launcher');
        return await Launcher.run(platform, dest);
    }

    /**
     * 命令行上传入口
     * @param platform
     * @param dest
     */
    public static async uploadProject(platform: TPlatform, dest: TBuildDest, accessToken?: TUploadAccessToken) {
        const { default: Launcher } = await import('../core/launcher');
        return await Launcher.upload(platform, dest, accessToken);
    }

    /**
     * 命令行发布入口
     * @param platform
     * @param dest
     */
    public static async publishProject(platform: TPlatform, dest: TBuildDest) {
        const { default: Launcher } = await import('../core/launcher');
        return await Launcher.publish(platform, dest);
    }
}
