// The popup only shows the state: the background service worker does the work.
const MESSAGES = {
  ended: 'Your sign-in has ended, please sign in again',
  unreachable: "Can't reach Peekaboo, try again",
};

const signedIn = document.getElementById('signed-in');
const message = document.getElementById('message');
const button = document.getElementById('sign-in');

function show({ email, problem }) {
  signedIn.textContent = email ? `Signed in as ${email}` : '';
  signedIn.hidden = !email;
  message.textContent = MESSAGES[problem] ?? '';
  message.hidden = !problem;
  button.hidden = Boolean(email);
}

button.addEventListener('click', async () => {
  button.disabled = true;
  try {
    show(await chrome.runtime.sendMessage({ type: 'signIn' }));
  } finally {
    button.disabled = false;
  }
});

show(await chrome.runtime.sendMessage({ type: 'status' }));
