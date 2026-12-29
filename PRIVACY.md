# Privacy

OpenVend is software you run on your own server. The people who run it, not the OpenVend
project, control the data in it. The project operates no service and receives nothing.

## What a server stores

- **Inventory you enter or import:** items, photos, prices, notes.
- **Your marketplace listings:** ids, titles, prices, quantities, status, photo URLs and
  descriptions as the marketplace reports them.
- **Sales:** order and line ids, item ids, quantities, prices and dates.
- **Marketplace credentials:** OAuth tokens (eBay), encrypted at rest. Browser-session
  marketplaces (Facebook, ...) keep their login in the worker's browser profile or your
  own browser, never on the server. What you type while signing in passes through the server
  to that browser and is not stored.
- **AI features, if you turn them on:** which model you use, and its API key and extra headers,
  encrypted at rest. Suggestions are saved only as part of an item, when you save it.
- **Checks of your photos:** whether each one is dark or blurry, and a short code that recognises
  the same picture. Both are worked out on your server.
- **Notifications, if you turn them on:** the key of your Firebase project, encrypted at rest, and for
  each phone an id from Firebase and what it wants to hear about. The id goes when the phone logs out.
- **Users of the server:** email, name, password hash, session tokens.
- **A log of the last two weeks:** each request with its time, path, network address, user and
  app version, and errors. Not what was searched for, sent or answered.

## What it does not store

No data about buyers or other marketplace users: no names, usernames, addresses,
messages or contact details. Order data is read only for the fields above.

## Sharing

A server sends data only to the marketplaces you connect, to do what you ask (import,
detect sales, delist, list). Nothing is sent to the OpenVend project or third parties, with
two exceptions you control: the AI features and notifications.

The AI features are off until an admin connects OpenAI, Claude or another server. Then that provider gets:

- **To suggest a listing:** up to four photos of the item, what you typed in its title,
  description, brand, size, condition and category, and your tag names. Photos are made smaller
  and lose their hidden data, such as where they were taken.
- **To suggest text for each marketplace:** the title, description, brand, size, condition and
  category of the item, and which marketplaces it is for. No photos.
- **To search in your own words:** the sentence you type, the names of your marketplaces and your
  tag names. Never the items.

What the provider does with it is up to its terms. With a model on your own server, nothing
leaves your network.

Notifications are off until an admin connects a Firebase project. Then Google, and Apple for iPhones,
gets the text of each notification, such as the title of the item, the price and the marketplace, to
deliver it to the phones that asked for it. The app contacts Firebase only on those phones. See
[docs/notifications.md](docs/notifications.md).

## Deletion

Disconnecting a marketplace account deletes its tokens, listings and jobs from the
server, and its browser profile from the worker. Deleting an item deletes its photos. Dropping the database deletes everything.
