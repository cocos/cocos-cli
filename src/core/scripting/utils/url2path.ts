import { isAbsolute } from 'path';
import { queryPath } from '@cocos/asset-db';
import Utils from '../../base/utils';

/**
 * 把 db:// 地址或 project:// 这类协议地址转成磁盘路径，绝对路径原样返回。
 * 脚本编译和资源库都要用；资源库在脚本编译之上，所以实现放在这里，资源库从这里引用。
 */
export function url2path(url: string) {
    if (isAbsolute(url)) {
        return url;
    }
    // 数据库地址转换
    if (url.startsWith('db://')) {
        return queryPath(url);
    }

    return Utils.Path.resolveToRaw(url);
}
