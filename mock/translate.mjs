// SPDX-License-Identifier: GPL-3.0-or-later
// Core API data to the music card's JSON. Pure functions: no network, no console calls.
// The card's field names were read from ps5-spotify-card. They have not
// been checked on our console, and only an existing partner name is known to work.

function card(item, { type, partnerName, contextId, total }) {
  const offer = { partnerName, contextUri: contextId ?? item.id, explicit: false, inLibrary: false, isPlayable: true, partnerDeepLink: item.id };
  if (type === 'track') offer.trackUri = item.id;
  const out = { id: item.id, name: item.title ?? item.name, cardType: type, metadata: { artists: item.artists ?? [], partnerOffers: [offer] } };
  if (item.artUrl) out.metadata.imagePrimary = { url: item.artUrl };
  if (item.durationMs) out.metadata.runLength = Math.round(item.durationMs / 1000);
  if (item.description) out.metadata.descriptionShort = item.description;
  if (total != null) out.total = out.songCount = total;
  return out;
}

/** Home page: one row with the playlists. */
export function homeCard(playlists, { partnerName, title }) {
  return {
    partnerName,
    strands: [{ id: 'playlists', name: title, partnerName, cards: playlists.map((p) => card(p, { type: 'playlist', partnerName, total: p.itemCount })) }],
  };
}

/** One opened playlist. `page` is an ItemPage. */
export function playlistDetail(playlist, page, { partnerName }) {
  return {
    ...card(playlist, { type: 'playlist', partnerName, total: page.total }),
    partnerName,
    strands: [{
      id: 'tracks', name: playlist.name, partnerName, total: page.total,
      cards: page.items.map((i) => card(i, { type: 'track', partnerName, contextId: playlist.id })),
    }],
  };
}
