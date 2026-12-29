# AI features

Optional, and off until an admin connects a model under **AI features**. You choose which one:

- **OpenAI**
- **Claude**
- **Your own server** with an OpenAI-compatible API: Ollama, LM Studio, llama.cpp, vLLM and others

What you get:

- **Listings from photos.** Add photos to a new item, and it suggests a title, description, brand,
  size, condition, category and tags. It only fills in empty fields. If you typed something, the
  suggestion is shown next to it. Nothing is saved until you save the item.
- **Text for each marketplace.** Under **Sell on**, choose **Write different text per marketplace**,
  then **Suggest text for each marketplace**. It rewords your title and description the way each one
  reads best and keeps to its title length. It adds no facts, and what you wrote yourself stays.
- **eBay's questions.** Fills in the category, item specifics and an estimated weight, and marks what it
  wrote. You check its guesses before the item goes up. See [eBay](ebay.md).
- **Search in your own words.** "Winter coats under $50 that have been up for two months" sets the
  search, filters and order for you. You see what it set and can change it.

- **Fewer questions in Review.** Where two things have alike titles but not the same photo, it compares
  their photos and titles, and drops those it is sure are different. It links and merges nothing. Runs by
  itself, a few pairs a minute, and needs a model that reads photos.

It never suggests a price, and it asks about what it can't see instead of guessing. It still makes
mistakes, so read a suggestion before you save it.

The normal search, the filters, automatic SKUs, the check for dark or blurry photos and the search for
duplicate items work without any of this. Those checks run on your own server.

## OpenAI or Claude

You need an API key. It is billed by use, apart from a ChatGPT or Claude subscription.

| Provider | Make a key | Model to start with |
|---|---|---|
| OpenAI | <https://platform.openai.com/api-keys> | `gpt-6.2-sol`; `gpt-6-luna` costs less |
| Claude | <https://platform.claude.com/settings/keys> | `claude-opus-5-6`; `claude-haiku-5-5` costs less |

In OpenVend, open **AI features**, choose **Connect**, pick the provider and paste the key. Then pick
a model from the list. OpenVend tries it with a test picture and says whether it can read photos.

Signing in with a subscription instead of a key isn't offered. Anthropic
[doesn't allow it](https://code.claude.com/docs/en/legal-and-compliance) for other apps. OpenAI has
a preview of it that only works when the app runs on
[the computer you sign in from](https://developers.openai.com/siwc/token-sharing-open-source/self-hosted-vms).

## Your own server

Enter its address as the **OpenVend server** reaches it, for example `http://192.168.1.60:11434`.
`localhost` doesn't work: inside Docker that is the OpenVend container itself. OpenVend adds the
`/v1` at the end if it's needed. Leave the key empty if your server has none.

Is there a proxy in front of it that wants more, such as Cloudflare Access? **Add a header** sends
extra headers along with every request, for example `CF-Access-Client-Id` and
`CF-Access-Client-Secret`.

The AI server has to accept connections from other machines:

| Server | Usual port | Listen on the network |
|---|---|---|
| Ollama | 11434 | Set `OLLAMA_HOST=0.0.0.0` and restart it |
| LM Studio | 1234 | Turn on **Serve on Local Network** in the server settings |
| llama.cpp (`llama-server`) | 8080 | Start it with `--host 0.0.0.0` |
| vLLM | 8000 | Listens on the network by default |

These servers usually have no password. Keep the port inside your home network.

**The model has to read images** for listings from photos. With Qwen, that depends on the version
you downloaded: in Ollama its page lists *Image* as input, LM Studio shows a vision badge, and
llama.cpp needs the matching `mmproj` file. OpenVend tells you if the model can't. The other features
work with any model.

Small models run at home make more mistakes than the large ones, most of all with brands and small
print. So OpenVend asks you to compare a brand it read from a photo with the label.

## If it doesn't work

- **"Couldn't reach an AI server"**: open `http://<address>/v1/models` from the machine that runs OpenVend. If that
  fails, it's the address, the firewall, a VPN that isn't connected, or the server only listens on
  itself. Everything else in OpenVend keeps working meanwhile.
- **It takes too long.** The first request loads the model, which can take a minute. OpenVend waits
  longer than that, but Cloudflare ends requests after about 100 seconds. If you use OpenVend
  through a [tunnel](remote-access.md), use it on your home address for the first one, or choose a
  smaller model.
- The reason for a failure is in the server's log: `docker compose logs server`.

## What is sent

To the provider you chose, and nobody else:

- **For a listing**: up to four photos, the cover first, what you typed in the title, description,
  brand, size, condition and category, and the names of your tags. Photos are made smaller first,
  and lose hidden data such as where they were taken.
- **For the text of each marketplace**: the title, description, brand, size, condition and category on
  the form, and which marketplaces are switched on. No photos.
- **For eBay's questions**: the same as for a listing, what the marketplace an item was copied from says
  about it, and eBay's own questions and categories. This also happens when an item goes up, once per item.
- **To compare two things that may be the same**: the title, size and first photo of each, made smaller in
  the same way.
- **For a search**: the sentence, the names of your marketplaces and your tags. Not your items.

Never prices, costs, notes, sales, or anything about buyers. The key and any extra headers are encrypted with
`SECRET_KEY`, never shown again, and only sent to the address you saved them for. **Turn off AI features** deletes it.
