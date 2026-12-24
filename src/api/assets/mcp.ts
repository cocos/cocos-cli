import { ResourceTemplate, type McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { assetManager } from '../../core/assets';
import type { McpContribution } from '../../mcp/contribution';

export default class AssetsMcpContribution implements McpContribution {
    /**
     * 注册项目资源 Resource Template，支持按 ccType 查询工程资源列表
     */
    registerResources(server: McpServer) {
        const template = new ResourceTemplate('cocos://assets/{ccType}', {
            list: undefined,
        });

        server.resource(
            'project-assets-by-type',
            template,
            {
                title: 'Project Assets by Type',
                description: 'Query project assets filtered by ccType, e.g. cc.ImageAsset, cc.SceneAsset, cc.Prefab, cc.Material, cc.AnimationClip, cc.Script',
                mimeType: 'application/json',
            },
            async (uri: URL, variables) => {
                const ccType = variables.ccType as string;
                console.error('registerAssetResources',ccType);
                const assetInfos = assetManager.queryAssetInfos({ ccType, compatibleFormat: true });
                const simplified = assetInfos
                    .filter((info) => !info.url?.startsWith('db://internal'))
                    .map((info) => ({
                    name: info.name,
                    url: info.url,
                    uuid: info.uuid,
                    type: info.type,
                    importer: info.importer,
                    file: info.file,
                    }));
                return {
                    contents: [{
                    uri: uri.href,
                        mimeType: 'application/json',
                        text: JSON.stringify(simplified, null, 2),
                    }],
                };
            }
        );
    }
}
