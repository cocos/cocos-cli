const path = require('node:path');

(async () => {
    const root = path.join(__dirname, '..');
    const { generateBundledBuiltinManifest } = require('../dist/core/metadata/builtin');
    const result = await generateBundledBuiltinManifest({ toolRoot: root });
    const count = Object.keys(result.manifest.classes).length;
    console.log(`Built-in component manifest: ${count} classes -> ${result.outputPath} (semanticsMatched=${result.semanticsMatched})`);
    if (!result.semanticsMatched) {
        throw new Error(`Engine semantics probe digest mismatch: ${result.manifest.semanticsDigest}`);
    }
})().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
