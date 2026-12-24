/** Private RPC data. Never accepted from an MCP tool's input schema. */
export interface TextToolToken {
    token: string;
    uuid: string;
    runtimeId: string;
    generation: number;
    /** Short edits must start on the clean revision observed by the host. */
    editRevision?: number;
}

export interface TextToolOptions {
    textToolWrite?: TextToolToken;
}

/** Forward only the internal authorization, not arbitrary bake options, to a save. */
export function toolWriteOptions(options: object): TextToolOptions & { checkConflict?: boolean } {
    const { textToolWrite } = options as TextToolOptions;
    return textToolWrite ? { textToolWrite, checkConflict: true } : {};
}
