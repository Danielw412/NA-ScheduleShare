/** Binary files bundled as Data modules (`[[rules]]` in wrangler.toml; the Vitest config loads them the same way). */
declare module '*.woff2' {
  const fontData: ArrayBuffer
  export default fontData
}

declare module '*.png' {
  const imageData: ArrayBuffer
  export default imageData
}
