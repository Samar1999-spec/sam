// Shared helpers for the public pages.
export async function api(path, body) {
  const res = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin',
  });
  let data = {};
  try { data = await res.json(); } catch {}
  if (!res.ok) { const e = new Error(data.error || `Request failed (${res.status})`); e.status = res.status; e.data = data; throw e; }
  return data;
}
export function bindAuthForm(form, endpoint) {
  const err = form.querySelector('.err'), btn = form.querySelector('button[type=submit]');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.textContent = ''; btn.disabled = true;
    try {
      const { next } = await api(endpoint, { email: form.email.value, password: form.password.value });
      const want = new URLSearchParams(location.search).get('next');
      location.href = want === 'app' ? '/app' : next;
    } catch (ex) { err.textContent = ex.message; btn.disabled = false; }
  });
}
