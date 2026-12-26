// Creates the public test logins from the README. Safe to repeat: npm run test-logins -- [url]
const url = process.argv[2] ?? 'http://localhost:4000';
const password = 'TomatoTest2026'; // public on purpose: these accounts protect nothing
const location = { lat: 12.9716, lng: 77.5946 };

const post = (path: string, body: object) => fetch(url + path, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

for (const role of ['customer', 'restaurant', 'rider']) {
  const email = `${role}@tomato.example.com`;
  const made = await post('/api/auth/register', { email, password, name: `Test ${role}`, role, location });
  const login = await post('/api/auth/login', { email, password });
  console.log(`${email}: ${made.status === 201 ? 'created' : `not created (${made.status})`}, login ${login.status}`);
  if (login.status !== 200) process.exitCode = 1;
}
