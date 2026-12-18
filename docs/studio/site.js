const byId = id => document.getElementById(id);
const nav = byId('nav');
const menu = byId('menu');
function setMenu(open) {
  nav.classList.toggle('open', open);
  menu.setAttribute('aria-expanded', String(open));
}
menu.addEventListener('click', () => setMenu(!nav.classList.contains('open')));
document.addEventListener('click', event => {
  if (!menu.contains(event.target)) setMenu(false);
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && nav.classList.contains('open')) {
    setMenu(false);
    menu.focus();
  }
});

const theater = byId('theater');
const video = theater.querySelector('video');
document.querySelectorAll('[data-start]').forEach(link => {
  link.addEventListener('click', event => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || !theater.showModal) return;
    event.preventDefault();
    theater.showModal();
    video.currentTime = Number(link.dataset.start);
    video.play().catch(() => {
      // Native controls remain available if the browser requires another tap.
      if (theater.open) video.focus();
    });
  });
});
byId('exit').addEventListener('click', () => theater.close());
theater.addEventListener('close', () => {
  video.pause();
  if (nav.contains(document.activeElement)) menu.focus();
});
theater.addEventListener('click', event => {
  if (event.target === theater) theater.close();
});

// Scores are fixed examples. No mailbox, model, storage or network is involved.
const messages = [
  { sender: 'Pants Warehouse', subject: 'Two legs. One price.', body: 'It’s been twelve years, Pat. We still think about you. Take 40% off khakis this weekend.', type: 'promo', age: 14, score: 93 },
  { sender: 'Mattress Planet', subject: 'Sleep on it. Again.', body: 'Free delivery on our entire mattress range until midnight.', type: 'promo', age: 8, score: 97 },
  { sender: 'Pants Warehouse', subject: 'We extended our final hours', body: 'Good news for knees. Your last chance just got another 48 hours.', type: 'promo', age: 12, score: 94 },
  { sender: 'The Weekend Digest', subject: 'Five excellent day trips', body: 'This week we head north to find the last drive-in diner on the lake.', type: 'digest', age: 11, score: 96 },
  { sender: 'Cheesecake Club', subject: 'A perk for your next visit', body: 'Your membership renews next Tuesday. Enjoy 20% off your next order.', type: 'promo', age: 9, score: 80 },
  { sender: 'Skyway', subject: 'Paris fares just dropped', body: 'Book a spring getaway before Friday and save on your flight.', type: 'promo', age: 2, score: 98, star: true },
  { sender: 'Pants Warehouse', subject: 'Your latest purchase', body: 'Payment received. One pair of pants. Total paid $49.95.', type: 'receipt', age: 144, score: 99 },
  { sender: 'Doris', subject: 'Re: The wedding photos', body: 'You’re married?! Call me. Love, Mom.', type: 'reply', age: 7, score: 99 }
];
const rules = byId('rules');
const confidence = byId('confidence');
const category = byId('category');
const approve = byId('approve');
const list = byId('messages');
const excluded = new Set();
let moved = new Set();
let expanded = null;

function decision(mail, index) {
  if (moved.has(index)) return 'In Trash';
  if (mail.type === 'receipt' || mail.type === 'reply') return 'Protected';
  if (mail.star && byId('keepStar').checked) return 'Starred';
  if (byId('older').checked && mail.age <= 6) return 'Too new';
  if (category.value !== 'both' && mail.type !== category.value) return 'Other mail';
  if (mail.score < Number(confidence.value)) return 'Review';
  return excluded.has(index) ? 'Excluded' : 'In batch';
}
function explain(mail, state) {
  const age = mail.age === 1 ? '1 month' : mail.age + ' months';
  const reason = {
    Protected:'This simulation always keeps receipts and conversations you replied to.',
    Starred:'You chose to keep starred messages.',
    'Too new':'This message is under the age limit you set.',
    'Other mail':'This type of mail is outside the selected category.',
    Review:'Below your threshold. This stays in the inbox for closer review.',
    Excluded:'You chose to leave this message in the inbox.',
    'In batch':'Matches your rules. It stays in the inbox until you approve.',
    'In Trash':'Moved in this simulation. Undo will put it back.'
  };
  const newsletter = category.value === 'digest' ||
    (category.value === 'both' && mail.type === 'digest');
  const matches = mail.type === (newsletter ? 'digest' : 'promo');
  return `<p>${mail.body}</p>
    <p><strong>Example Decisions checks · ${age} ago</strong></p>
    <div>Is this a ${newsletter ? 'newsletter' : 'promotion'}? <b>${matches ? 'Yes' : 'No'} · ${mail.score}%</b></div>
    <div>Is this a receipt? <b>${mail.type === 'receipt' ? 'Yes' : 'No'} · 99%</b></div>
    <div>Did I reply? <b>${mail.type === 'reply' ? 'Yes' : 'No'} · 100%</b></div>
    <p>${reason[state]}</p>`;
}
function candidates() {
  return messages.map((mail, i) => decision(mail, i) === 'In batch' ? i : -1).filter(i => i >= 0);
}
function render() {
  const active = candidates().length;
  const done = moved.size > 0;
  rules.disabled = done;
  byId('percent').textContent = confidence.value + '%';
  byId('count').textContent = done ? moved.size + ' moved to Trash' : active + ' in batch';
  byId('inbox').textContent = (messages.length - moved.size) + ' in Inbox';
  list.innerHTML = messages.map((mail, i) => {
    const state = decision(mail, i);
    const included = state === 'In batch';
    const toggle = !done && (included || state === 'Excluded');
    return `<div class="message">
      <div class="row">
        <button class="subject" id="mail-${i}" data-details="${i}" aria-controls="why-${i}" aria-expanded="${expanded === i}">
          ${mail.star ? '★ ' : ''}${mail.subject}
          <small>${mail.sender} · ${mail.age} mo</small>
        </button>
        <span class="status ${included ? 'in' : state === 'Review' ? 'hold' : ''}">${mail.score}%<br>${state}</span>
        ${toggle ? `<button class="action" id="toggle-${i}" data-toggle="${i}" aria-label="${included ? 'Exclude' : 'Restore'} ${mail.subject}">${included ? 'Exclude' : 'Restore'}</button>` : ''}
      </div>
      <div id="why-${i}" class="why" ${expanded === i ? '' : 'hidden'}>${explain(mail, state)}</div>
    </div>`;
  }).join('');
  byId('result').textContent = done ? 'Batch complete. Undo to try different rules.' :
    active ? 'Simulation only. Your real inbox is untouched.' : 'Nothing matches. Change a rule or reset the demo.';
  approve.disabled = !done && !active;
  approve.textContent = done ? 'Undo batch' : active ? 'Approve & move ' + active + ' to Trash' : 'No mail selected';
}
rules.addEventListener('input', render);
list.addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button) return;
  if (button.hasAttribute('data-toggle')) {
    const i = Number(button.dataset.toggle);
    if (excluded.has(i)) excluded.delete(i);
    else excluded.add(i);
  } else {
    const i = Number(button.dataset.details);
    expanded = expanded === i ? null : i;
  }
  render();
  byId(button.id).focus({preventScroll:true});
});
approve.addEventListener('click', () => {
  const restored = moved.size;
  moved = restored ? new Set() : new Set(candidates());
  render();
  if (restored) byId('result').textContent = 'Restored ' + restored + ' to the inbox. Your rules are unchanged.';
});
byId('reset').addEventListener('click', () => {
  category.value = 'promo';
  confidence.value = '90';
  byId('keepStar').checked = byId('older').checked = true;
  excluded.clear();
  moved.clear();
  expanded = null;
  render();
});
render();

const quantity = byId('quantity');
const tokens = byId('tokens');
function calculate() {
  const valid = quantity.validity.valid && tokens.validity.valid;
  const total = quantity.valueAsNumber * tokens.valueAsNumber;
  const usd = total * 0.10 / 1_000_000;
  byId('total').textContent = valid ? total.toLocaleString('en-US') : '—';
  byId('dollars').textContent = !valid ? '—' : usd < .01 ? '< $0.01' :
    usd.toLocaleString('en-US', {style:'currency',currency:'USD'});
  byId('quip').textContent = !valid ? '“Whole numbers, please. I have a reputation.”' :
    usd < .01 ? '“I can’t even give you change for that.”' :
    usd < .5 ? '“I spent more than that printing the receipt!”' :
    usd < 2 ? '“That’s coming out of the staple budget.”' :
    usd < 10 ? '“We’re getting into lunch money here.”' :
    '“Let’s start with headers and see what really needs scoring.”';
}
[quantity, tokens].forEach(input => input.addEventListener('input', calculate));
calculate();
