import type { IMiddlewareContribution } from '../../server/interfaces';
import { buildResourceRoute, serveBuildResource } from '../../server/build-resources';

export { buildResourceRoute, clearBuildPaths, getBuildPath, getBuildUrlPath, registerBuildPath, serveBuildResource } from '../../server/build-resources';

export default {
    get: [{ url: buildResourceRoute, handler: serveBuildResource }],
} as IMiddlewareContribution;
