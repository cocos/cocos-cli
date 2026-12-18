import { ACCESS_TOKEN_ENV, resolveBuildToken } from '../../auth/build-token';
import { OAUTH_CLIENT_ID, resolveClientId } from '../../auth/oauth';

/**
 * The access token the OpenPaaS platform works with.
 *
 * The platform plugin does not know where a sign-in is kept. It takes its token from the `accessToken` build
 * option, then from OPENPAAS_ACCESS_TOKEN. A platform that runs this program under its own client sets that
 * variable itself, and nothing is done here. For the client cocos-cli nobody sets it, so this program puts the
 * sign-in stored on this machine there before a task of the platform starts.
 *
 * It goes into the variable and not into the build options: the options are written to
 * cocos.compile.config.json in the build directory and to the build log.
 *
 * The stored sign-in is for the addresses the platform has built in. Where the project or the environment
 * names another upload address, the sign-in is not handed over, and the token for that address has to be given
 * as `accessToken` or in the variable.
 */
const TOKEN_PLATFORM = 'openpaas';
const UPLOAD_ADDRESS_ENV = 'OPENPAAS_UPLOAD_BASE_URL';

export interface PlatformTokenOptions {
    env?: NodeJS.ProcessEnv;
    sessionFile?: string;
    warn?: (message: string) => void;
}

/** What this process put into the variable, to take it back before the next task. */
let provided: string | undefined;

/**
 * Called once where a build or a stage of `platform` is started from outside, with the options of that platform
 * (`packages[platform]`). The tasks it starts in turn, its child platforms and its next stages, run with what
 * was decided here.
 */
export function providePlatformAccessToken(platform: string, packageOptions: Record<string, unknown> | undefined, options: PlatformTokenOptions = {}): void {
    const env = options.env ?? process.env;
    // The sign-in may have changed since the last task, and another platform has no use for it.
    if (provided !== undefined && env[ACCESS_TOKEN_ENV] === provided) {
        delete env[ACCESS_TOKEN_ENV];
    }
    provided = undefined;

    if (platform !== TOKEN_PLATFORM || resolveClientId(env) !== OAUTH_CLIENT_ID) {
        return;
    }
    const given = (value: unknown) => typeof value === 'string' && value.trim() !== '';
    if (given(env[ACCESS_TOKEN_ENV]) || given(packageOptions?.accessToken)) {
        return;
    }
    const token = resolveBuildToken({ env, sessionFile: options.sessionFile });
    if (token.accessToken === undefined) {
        // No sign-in to hand over. The platform reports the missing token where it needs one.
        return;
    }
    if (given(packageOptions?.uploadBaseUrl) || given(env[UPLOAD_ADDRESS_ENV])) {
        const message = `The sign-in of this machine is not handed to ${platform}: its upload address is set by the project or the environment (uploadBaseUrl, ${UPLOAD_ADDRESS_ENV}), and the sign-in is only for the built-in addresses. Give the token for that address as accessToken or in ${ACCESS_TOKEN_ENV}.`;
        // console.warn is called on console: the CLI's console reads its own state there.
        if (options.warn) {
            options.warn(message);
        } else {
            console.warn(message);
        }
        return;
    }
    env[ACCESS_TOKEN_ENV] = token.accessToken;
    provided = token.accessToken;
}
