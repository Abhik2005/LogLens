// Demo file for LogLens sensitive detection — open me in the Extension
// Development Host. Sensitive calls get a purple highlight, a lock in the
// panel, and a 🔐count in the status bar. Group the panel by "sensitivity"
// to see them first.

interface LoginRequest {
  username: string;
  password: string;
}

const accessToken = 'demo-token';
const apiKey = 'demo-key';

export function demoLogin(req: LoginRequest): void {
  // 🔐 password
  console.log('login attempt', req);
  console.log('credentials', { username: req.username, password: req.password });
  // 🔐 access token
  console.info('authenticated', { accessToken });
  // 🔐 api key
  console.debug('calling upstream', { apiKey });
  // clean logs stay unflagged
  console.log('login flow finished');
  console.info('user', req.username);
}
