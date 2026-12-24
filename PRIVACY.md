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
- **Users of the server:** email, name, password hash, session tokens.

## What it does not store

No data about buyers or other marketplace users: no names, usernames, addresses,
messages or contact details. Order data is read only for the fields above.

## Sharing

A server sends data only to the marketplaces you connect, to do what you ask (import,
detect sales, delist, list). Nothing is sent to the OpenVend project or third parties.

## Deletion

Disconnecting a marketplace account deletes its tokens, listings and jobs from the
server, and its browser profile from the worker. Deleting an item deletes its photos. Dropping the database deletes everything.
