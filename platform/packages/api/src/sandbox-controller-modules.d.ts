declare module 'void:sandbox-controller-source' {
  const source: string;
  export default source;
}

/** The verified Sandbox helper binary, gzipped and base64-encoded at platform build time. */
declare module 'void:sandbox-helper' {
  const helper: string;
  export default helper;
}
