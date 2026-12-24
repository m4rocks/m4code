import manifest from "../../package.json" with { type: "json" };

/** This build's version, as releases name it. A trial build may be packaged under another, which the bundler writes in. */
export const VERSION: string = process.env.M4CODE_VERSION || manifest.version;
