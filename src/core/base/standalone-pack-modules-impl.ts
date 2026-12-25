/**
 * 包模块惰性 thunk 表的源码占位实现（供 tsc 编译与非 bundle 构建使用，恒为空表）。
 * 在 workflow/build-standalone-bundle.cjs 构建自包含 bundle 时，esbuild 会把本模块重定向到
 * 包含完整 thunk 表的虚拟模块；模块表只存放 () => require(...) 箭头函数，不会在模块初始化时执行目标模块体。
 */
export const STANDALONE_PACK_THUNKS: Record<string, () => unknown> = {};
