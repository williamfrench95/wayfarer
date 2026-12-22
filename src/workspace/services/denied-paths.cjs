'use strict';

const DENIED_DIRECTORIES = Object.freeze([
  '.ssh', '.aws', '.gnupg', '.docker', '.kube', '.azure', '.gcloud',
  'secrets', '.secrets', '.credentials',
]);
const DENIED_FILENAMES = Object.freeze([
  '.npmrc', '.netrc', '.git-credentials', '.gitconfig', '.htpasswd', '.pgpass',
  '.my.cnf', 'credentials', 'credentials.json', 'kubeconfig',
  'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519',
  'secrets.json', 'secrets.yaml', 'secrets.yml', 'service-account.json',
]);
const DENIED_EXTENSIONS = Object.freeze([
  '.pem', '.key', '.pfx', '.p12', '.jks', '.keystore', '.ppk', '.asc', '.gpg',
  '.kdbx', '.der', '.crt', '.cer', '.p8', '.ovpn', '.tfstate', '.sqlite', '.db',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.tiff',
  '.zip', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar', '.tar',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.class', '.jar', '.wasm',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.mp4', '.mov', '.wav', '.flac', '.avi', '.mkv', '.pdf',
  '.psd', '.ai', '.sketch', '.fig', '.blend',
  '.o', '.obj', '.a', '.lib', '.pyc', '.nupkg', '.pack', '.idx',
]);

// Returns a human reason when the path names something a read-only service
// must never fetch, or null when the path is ordinary source.
function deniedPathReason(value) {
  const segments = value.split('/').filter(segment => segment !== '' && segment !== '.');
  for (const segment of segments) {
    const lower = segment.toLowerCase();
    if (lower === '.env' || lower.startsWith('.env.')) return 'environment file';
    if (DENIED_DIRECTORIES.indexOf(lower) >= 0) return 'credential directory';
    if (DENIED_FILENAMES.indexOf(lower) >= 0) return 'credential file';
    const dot = lower.lastIndexOf('.');
    if (dot > 0 && DENIED_EXTENSIONS.indexOf(lower.slice(dot)) >= 0) return 'binary or key file';
  }
  return null;
}

module.exports = { deniedPathReason };
