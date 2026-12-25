{{flutter_js}}
{{flutter_build_config}}

// Load everything from where this script came from: the server puts each version of the app under an
// address of its own, so no cache on the way can hand out an old one.
{
  const base = new URL('.', document.currentScript.src).href;
  _flutter.loader.load({
    config: { entrypointBaseUrl: base, assetBase: base, canvasKitBaseUrl: `${base}canvaskit/` },
  });
}
