# AI features

Optional, and off until an admin connects a model under **AI features**: OpenAI, Claude, or your own server with an
OpenAI-compatible API (Ollama, LM Studio, llama.cpp, vLLM and others).

- **Listings from photos.** Suggests a title, description, brand, size, condition, category and tags for a new
  item. It fills in empty fields only, and nothing is saved until you save the item.
- **Text for each marketplace.** Under **Sell on**, choose **Write different text per marketplace**, then **Suggest text for
  each marketplace**. It rewords your text to suit each one and adds no facts.
- **What marketplaces ask.** Finds the category, brand, size and more that eBay and Mercari ask for, for all your items and
  before you list them. It saves what the item says itself, and a category it is sure about. Other answers that are needed wait under
  **To fix** until you confirm them, one by one or for many items at once. It never fills in the condition. You can switch this off. With OpenAI or Claude, it asks before it goes through more than 20 items.
- **Search in your own words.** "Winter coats under $50 that have been up for two months" sets the search, filters and
  order. You can change what it set.
- **Fewer questions in Review.** Where only two titles are alike, it compares the photos too and drops pairs it is sure are
  different. It links nothing. Runs by itself, if the model reads images.

It never suggests a price. It makes mistakes, so read a suggestion before you save it.

Normal search, filters, automatic SKUs, and the checks for bad photos and duplicates work without AI.

## OpenAI or Claude

You need an API key. It is billed by use, apart from a ChatGPT or Claude subscription.

| Provider | Make a key | Model to start with |
|---|---|---|
| OpenAI | <https://platform.openai.com/api-keys> | `gpt-6.2-sol`; `gpt-6-luna` costs less |
| Claude | <https://platform.claude.com/settings/keys> | `claude-opus-5-6`; `claude-haiku-5-5` costs less |

Under **AI features**, choose **Connect**, pick the provider, paste the key and pick a model. OpenVend tests whether it
can read photos.

You can't sign in with a subscription instead. Anthropic
[doesn't allow it](https://code.claude.com/docs/en/legal-and-compliance) for other apps, and OpenAI's preview only works
on [the computer you sign in from](https://developers.openai.com/siwc/token-sharing-open-source/self-hosted-vms).

## Your own server

Enter its address as the **OpenVend server** reaches it, such as `http://192.168.1.60:11434`. `localhost` doesn't work:
inside Docker that is the OpenVend container. Leave the key empty if there is none. If a proxy in front of it wants more, such as
Cloudflare Access, **Add a header** sends extra headers along.

The AI server has to accept connections from other machines:

| Server | Usual port | Listen on the network |
|---|---|---|
| Ollama | 11434 | Set `OLLAMA_HOST=0.0.0.0` and restart it |
| LM Studio | 1234 | Turn on **Serve on Local Network** in the server settings |
| llama.cpp (`llama-server`) | 8080 | Start it with `--host 0.0.0.0` |
| vLLM | 8000 | Does so by default |

These servers usually have no password, so keep the port inside your home network.

Listings from photos need a **model that reads images**. Ollama lists *Image* as input on the model's page, LM Studio shows a
vision badge, and llama.cpp needs the matching `mmproj` file. Text and search work with any
model.

Small models make more mistakes, most of all with brands and small print. Compare the brand with the label.

## If it doesn't work

- **"Couldn't reach an AI server"**: open `http://<address>/v1/models` from the machine that runs OpenVend. If that fails,
  it's the address, the firewall, a VPN, or the server only listens on itself.
- **It takes too long.** The first request loads the model, which can take a minute. Through a
  [tunnel](remote-access.md), Cloudflare gives up after about 100 seconds: use your home address for the first one, or a
  smaller model.
- **Anything else**: `docker compose logs server` has the reason.

## What is sent

Only to the provider you chose:

| For | Sent |
|---|---|
| A listing from photos | Up to four photos, what you typed in the title, description, brand, size, condition and category, and your tag names |
| Text for each marketplace | The same fields, and which marketplaces are on. No photos. |
| What marketplaces ask | The same fields, up to four photos, what the marketplace the item came from says about it, and the questions. Runs by itself, once per item and again when its text changes. |
| Comparing two things in Review | Title, size and first photo of each. Runs by itself. |
| A search | The sentence, your marketplaces and your tag names. Not your items. |

Photos are made smaller and lose hidden data such as location. Prices, costs, notes, sales and anything about buyers are never sent.

The key and extra headers are encrypted with `SECRET_KEY`, never shown again, and only sent to the address you saved them
for. **Turn off AI features** deletes them.
