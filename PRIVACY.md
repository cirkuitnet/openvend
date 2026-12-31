# Privacy

You run OpenVend on your own server. Whoever runs a server controls its data. The OpenVend project
operates no service and receives nothing.

## What a server stores

- **Inventory:** items, photos, prices, costs, notes, tags.
- **Your listings:** what the marketplace reports about them, such as title, price, status, description and photos.
- **Sales:** order and line ids, item ids, quantities, prices, dates.
- **eBay sign-in:** OAuth tokens, encrypted.
- **Facebook and Mercari sign-in:** only in the worker's browser profile, never on the server. What you type
  while signing in passes through the server and isn't stored.
- **Photo checks:** whether a photo is dark or blurry, and a code that recognizes the same picture. Worked out on
  your server.
- **AI features, if on:** provider, model, encrypted API key and extra headers, and which possible matches the model
  called different. Suggestions are saved with the item. Some are saved without asking: the answers to eBay's
  questions when an item goes up.
- **Notifications, if on:** your Firebase key, encrypted, and for each phone an id and what it wants to hear about.
  The id goes when the phone logs out.
- **Users:** email, name, password hash, sessions, and the link to an OpenID account if they use one.
- **Two weeks of logs:** time, path, network address, user and app version of each request, and errors. Not what was
  searched for, sent or answered.

It stores nothing about buyers or other marketplace users: no names, addresses, messages or contact details.

## What leaves the server

Your marketplaces get what is needed to do what you ask. Two optional features send data elsewhere, and both are off
until an admin connects them.

**AI features** send to the provider you chose:

- **Listing from photos, eBay's questions:** up to four photos, the item's text fields and your tag names. For eBay also
  what the marketplace an item came from says about it.
- **Text for each marketplace:** the item's text fields. No photos.
- **Comparing possible matches:** title, size and first photo of both. Runs by itself.
- **Search in your own words:** the sentence, your marketplaces and your tag names. Not your items.

Photos are made smaller and lose hidden data such as location. With a model on your own server, nothing
leaves your network. Details: [docs/ai.md](docs/ai.md#what-is-sent).

**Notifications** send their text, such as the item's title, price and marketplace, to Google, and for iPhones to Apple.
Details: [docs/notifications.md](docs/notifications.md#what-google-and-apple-see).

If you use an OpenID provider or a Cloudflare Tunnel, those see your sign-ins or your traffic.

## Deletion

- Disconnecting a marketplace deletes its tokens, jobs, browser profile and OpenVend's copy of its listings. Your items, sales
  and the listings on the marketplace stay. A worker that is offline deletes the profile when it is back.
- Deleting an item deletes its photos.
- `docker compose down -v` deletes everything on that machine for good: database, photos, logs and signed-in browsers. A
  worker on another computer has its own volume.
