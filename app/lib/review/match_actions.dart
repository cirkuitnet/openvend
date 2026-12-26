import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/data.dart';
import '../core/format.dart';
import '../widgets/states.dart';

// Rows and dialogs are often gone by the time the server answers, so these go through the
// container, and [context] should be the page's.

typedef Pick = ({MatchSide from, String itemId});

MatchFrom _refTo(MatchSide side) => MatchFrom(kind: side.kind, id: side.id);

/// These are the same.
Future<void> linkMatches(BuildContext context, List<Pick> picks) async {
  final container = ProviderScope.containerOf(context);
  const most = 500;
  var linked = 0;
  try {
    for (var i = 0; i < picks.length; i += most) {
      final result = await container
          .read(apiProvider)
          .matches
          .linkMatches(
            body: LinkMatchesRequest(
              matches: [for (final p in picks.skip(i).take(most)) MatchChoice(from: _refTo(p.from), itemId: p.itemId)],
            ),
          );
      linked += result.linked;
    }
  } finally {
    refreshInventory(container.invalidate);
  }
  final left = picks.length - linked;
  if (!context.mounted) return;
  showMessage(
    context,
    [
      if (linked > 0 || left == 0) 'Linked ${count(linked)}.',
      if (left > 0) '${count(left)} changed in the meantime, so OpenVend left ${left == 1 ? 'it' : 'them'} alone.',
    ].join(' '),
  );
}

/// Not the same. Without [itemId], [from] is none of the items it looked like.
Future<void> separateMatch(BuildContext context, MatchSide from, String? itemId) async {
  final container = ProviderScope.containerOf(context);
  final result = await container
      .read(apiProvider)
      .matches
      .separateMatch(
        body: SeparateMatchRequest(from: _refTo(from), itemId: itemId),
      );
  refreshInventory(container.invalidate);
  if (!context.mounted) return;
  final created = result.createdItem;
  showMessage(context, created == null ? 'Kept apart.' : 'Added "${created.title}" as its own item.');
}

Future<void> ignoreListing(BuildContext context, String id) async {
  final container = ProviderScope.containerOf(context);
  final listings = container.read(apiProvider).listings;
  await listings.ignoreListing(id: id);
  refreshInventory(container.invalidate);
  if (!context.mounted) return;
  showMessage(
    context,
    'Ignored. OpenVend will leave it alone.',
    action: SnackBarAction(
      label: 'Undo',
      onPressed: () async {
        await listings.unlinkListing(id: id);
        refreshInventory(container.invalidate);
      },
    ),
  );
}
