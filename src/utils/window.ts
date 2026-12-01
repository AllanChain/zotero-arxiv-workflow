export { isWindowAlive };

/**
 * Check if the window is alive.
 * Useful to prevent opening duplicate windows.
 * @param win
 */
function isWindowAlive(
  win?: Window | WindowProxy,
): win is Window | WindowProxy {
  return Boolean(win && !Components.utils.isDeadWrapper(win) && !win.closed);
}
