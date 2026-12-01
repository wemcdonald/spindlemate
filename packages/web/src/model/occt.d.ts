// occt-import-js 0.0.23 ships no types: an Emscripten factory (CommonJS/UMD).
declare module "occt-import-js" {
  interface OcctModuleOverrides {
    wasmBinary?: ArrayBuffer;
    locateFile?: (path: string) => string;
  }
  const init: (overrides?: OcctModuleOverrides) => Promise<unknown>;
  export default init;
}
