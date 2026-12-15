import { readChat } from './stream.mjs';

const get = id => document.getElementById(id);
const thread = get('thread'), progress = get('progress'), intro = get('intro');
const clear = get('clear'), send = get('send'), input = document.querySelector('textarea');
const labels = { accepted: 'Question received…', context: 'Checking the OneHook guide…', drafting: 'Writing a reply…' };
let active;
let messages = [];

function update() {
  send.disabled = !!active || !input.value.trim();
  input.style.height = 'auto';
  input.style.height = input.scrollHeight + 'px';
}

function line(text, author) {
  const item = document.createElement('article');
  if (author === 'you') item.className = 'you';
  else {
    const tag = document.createElement('strong');
    tag.textContent = author;
    item.append(tag);
  }
  item.append(document.createTextNode(text));
  thread.append(item);
  window.scrollTo(0, document.body.scrollHeight);
}

async function ask(question) {
  if (active || !question) return;
  const controller = new AbortController();
  active = controller;
  intro.hidden = true;
  clear.hidden = false;
  line(question, 'you');
  input.value = '';
  update();
  input.focus();
  progress.textContent = 'Sending…';
  try {
    const next = [...messages, { role: 'user', content: question }];
    const body = () => JSON.stringify({ messages: next });
    while (next.length > 1 && new Blob([body()]).size > 30000) next.splice(0, 2);
    const response = await fetch('/api/public/product-chat', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      credentials: 'omit', redirect: 'error', body: body(),
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(18000)]),
    });
    const answer = await readChat(response, phase => {
      if (active === controller) progress.textContent = labels[phase] ?? 'Working…';
    });
    if (active !== controller) return;
    line(answer.reply, 'Mr OneHook');
    messages = [...next, { role: 'assistant', content: answer.reply }].slice(-8);
  } catch (error) {
    if (active !== controller) return;
    if (!input.value) input.value = question;
    line(error.status === 429 ? 'Please wait a minute before trying again.' : 'I couldn’t get an answer. Please try again.', 'Mr OneHook');
  } finally {
    if (active === controller) {
      active = undefined;
      progress.textContent = '';
      update();
    }
  }
}

input.addEventListener('input', update);
input.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    ask(input.value.trim());
  }
});
document.querySelector('form').addEventListener('submit', event => {
  event.preventDefault();
  ask(input.value.trim());
});
for (const button of document.querySelectorAll('.choices button')) {
  button.onclick = () => ask(button.textContent.trim());
}
clear.onclick = () => {
  active?.abort();
  active = undefined;
  messages = [];
  thread.replaceChildren();
  progress.textContent = input.value = '';
  intro.hidden = false;
  clear.hidden = true;
  update();
  input.focus();
};
update();
