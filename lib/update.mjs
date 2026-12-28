import { execFileSync } from 'node:child_process';
import { path, read, root, version } from './store.mjs';

// Updates only this checkout. Settings and stored runs are in CLAUDEX_HOME.
export function selfUpdate() {
  const git = (...args) => execFileSync('git',['-C',root,...args],{encoding:'utf8',stdio:['inherit','pipe','pipe']}).trim();
  const attempt = (args,message) => {
    try { return git(...args); }
    catch (e) { throw Error(e.code === 'ENOENT' ? 'Git is not installed' : message+(e.stderr ? '\n'+e.stderr.trim() : '')); }
  };
  // The prefix is empty only at the top of a checkout. Comparing paths fails
  // on Windows, where one folder can have two spellings.
  const prefix = attempt(['rev-parse','--show-prefix'],'This copy is not a Git checkout. Download the new version instead.');
  if (prefix) throw Error('This copy is not its own Git checkout. Download the new version instead.');
  if (attempt(['status','--porcelain','--untracked-files=no'],'Could not check for local changes.')) {
    throw Error('Not updated, because this checkout has local changes. Commit or undo them first: '+root);
  }
  const before = attempt(['rev-parse','HEAD'],'Could not read the current commit.');
  attempt(['pull','--ff-only','--quiet'],'Not updated.');
  if (attempt(['rev-parse','HEAD'],'Could not read the new commit.') === before) return 'Already up to date ('+version+').';
  const next = read(path.join(root,'package.json')).version;
  return 'Updated from '+version+' to '+next+(next === version ? ' (new commits, same version)' : '')+
    '. Your settings and stored runs are unchanged.\nRestart your apps to use it. See CHANGELOG.md for what changed.';
}
