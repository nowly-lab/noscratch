interface CloudflareEnv {
  RELEASES: R2Bucket;
}
declare module "*.sh?raw" {
  const text: string;
  export default text;
}
