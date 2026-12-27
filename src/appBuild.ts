/**
 * This release's number, read from the page. Written into the code instead, it
 * would rename almost every file on each release and phones would fetch them all again.
 */
export const appBuild = (): number =>
  Number((globalThis.document?.querySelector?.('meta[name="fairshare-build"]') as HTMLMetaElement | null | undefined)?.content) || __APP_BUILD__;
