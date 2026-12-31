const demo = document.getElementById('demo');
const story = document.getElementById('story');
const price = document.getElementById('price');
const buttons = document.querySelectorAll('[data-sell]');

// Mirrors what the server does: it ends an eBay listing, marks a Facebook one sold, deactivates a Mercari one.
const ended = { ebay: ['is-ended', 'Ended by OpenVend'], facebook: ['is-ended', 'Marked sold by OpenVend'], mercari: ['is-ended', 'Deactivated by OpenVend'] };
const outcomes = {
  facebook: {
    ...ended,
    facebook: ['is-sold', 'Sold'],
    story: 'OpenVend sees the sale at its next Facebook check, usually within an hour, then ends the eBay listing and deactivates the Mercari one. If it has already sold there too, you get an alert.',
  },
  ebay: {
    ...ended,
    ebay: ['is-sold', 'Sold'],
    story: 'OpenVend sees the sale within about 10 minutes, then marks the Facebook listing sold and deactivates the Mercari one.',
  },
  mercari: {
    ...ended,
    mercari: ['is-sold', 'Sold'],
    story: 'OpenVend sees the sale at its next Mercari check, usually within an hour, then ends the eBay listing and marks the Facebook one sold.',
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
