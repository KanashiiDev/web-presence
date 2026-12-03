// Builds a TomSelect with the shared popup settings (auto-width + simplebar plugins).
// Callers keep their own requestAnimationFrame wrapping and onChange.
function createTomSelect(el, { plugins = true, onChange } = {}) {
  const config = { controlInput: null, sortField: false };
  if (plugins) {
    config.plugins = {
      auto_width: { isExtension: true, maxWidth: 125 },
      simplebar: { isExtension: true },
    };
  }
  if (onChange) config.onChange = onChange;
  return new TomSelect(el, config);
}
