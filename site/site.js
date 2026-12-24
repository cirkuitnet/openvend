const demo = document.getElementById('demo');
const story = document.getElementById('story');
const price = document.getElementById('price');
const buttons = document.querySelectorAll('[data-sell]');

// Mirrors what the server does today: it can end an eBay listing, but not a Facebook one.
const outcomes = {
  facebook: {
    ebay: ['is-ended', 'Ended by OpenVend'],
    facebook: ['is-sold', 'Sold'],
    story: 'OpenVend sees the sale at its next Facebook check, usually within 4 hours, and ends the eBay listing itself. If it has already sold on eBay too, you get an alert.',
  },
  ebay: {
    ebay: ['is-sold', 'Sold'],
    facebook: ['is-you', 'Take this one down yourself'],
    story: 'OpenVend sees the sale within about 10 minutes. It can’t take Facebook listings down yet, so it puts an alert in the app with a link to the one you need to remove.',
  },
};

for (const button of buttons) {
  button.addEventListener('click', () => {
    const outcome = outcomes[button.dataset.sell];
    for (const b of buttons) b.setAttribute('aria-pressed', String(b === button));
    demo.dataset.state = 'sold';
    price.textContent = 'Sold $120';
    story.textContent = outcome.story;
    for (const row of demo.querySelectorAll('[data-at]')) {
      const [look, label] = outcome[row.dataset.at];
      row.className = look;
      row.querySelector('.st').textContent = label;
    }
  });
}

for (const button of document.querySelectorAll('.copy')) {
  button.addEventListener('click', async () => {
    const code = button.parentElement.querySelector('code');
    try {
      await navigator.clipboard.writeText(code.textContent);
      button.textContent = 'Copied';
      setTimeout(() => (button.textContent = 'Copy'), 2000);
    } catch {
      getSelection().selectAllChildren(code);
    }
  });
}
