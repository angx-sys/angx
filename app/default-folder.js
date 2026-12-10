import path from 'node:path';

// The app's default data folder (D37): <XDG data home>/angx-client/data. Per the XDG Base Directory
// specification, XDG_DATA_HOME counts only if it is an absolute path; empty or relative means unset,
// and the data home is then ~/.local/share. `env` and `home` are passed in so a test can supply them.
export function defaultDataFolder(env, home) {
  if (typeof home !== 'string' || !path.isAbsolute(home)) throw new Error('the home folder must be an absolute path');
  const set = env.XDG_DATA_HOME;
  const dataHome = typeof set === 'string' && path.isAbsolute(set) ? set : path.join(home, '.local', 'share');
  return path.join(dataHome, 'angx-client', 'data');
}
