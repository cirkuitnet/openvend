import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/data.dart';
import '../core/format.dart';
import '../core/marketplaces.dart';
import '../widgets/dialogs.dart';
import '../widgets/states.dart';
import 'selection.dart';

/// Whether any connected marketplace can move old listings back up.
final canRenewProvider = Provider.autoDispose<bool>(
  (ref) => ref.watch(accountsProvider).value?.any((a) => a.renew != null) ?? false,
);

/// Whether any of them leaves that to a person.
final renewsByHandProvider = Provider.autoDispose<bool>(
  (ref) => ref.watch(accountsProvider).value?.any((a) => a.renew?.automatic == false) ?? false,
);

/// Puts the selected listings in line to be renewed, after saying once how many that are.
Future<void> renewSelected(BuildContext context) => attempt(context, () async {
  final container = ProviderScope.containerOf(context);
  final selection = container.read(selectionProvider);
  if (selection == null) return;
  final body = selection.toRequest();
  final summary = await container.read(apiProvider).bulk.summarizeItems(body: SummarizeItemsRequest(selection: body));
  if (!context.mounted) return;

  final ready = summary.accounts.where((a) => a.toRenew > 0).toList();
  if (ready.isEmpty) {
    final next = summary.accounts
        .map((a) => a.renewNext)
        .nonNulls
        .fold<DateTime?>(null, (first, at) => first == null || at.isBefore(first) ? at : first);
    showMessage(
      context,
      next == null
          ? 'None of these can be renewed right now.'
          : 'Too early to renew these. The first can be on ${shortDate(next)}.',
    );
    return;
  }
  final markets = container.read(marketsProvider);
  final accounts = container.read(accountsProvider).value ?? const [];
  final listings = ready.fold(0, (n, a) => n + a.toRenew);
  final ok = await confirm(
    context,
    title: 'Renew ${plural(listings, 'listing')}?',
    message: [
      for (final a in ready)
        [
          'Moves ${count(a.toRenew)} back up on ${markets.name(a.marketplace)}',
          if (accounts.where((x) => x.id == a.accountId).firstOrNull?.renew case final renew?)
            ', up to ${count(renew.perDay)} a day',
          '.',
        ].join(),
    ].join('\n\n'),
    action: 'Renew',
  );
  if (!ok) return;
  final done = await container.read(apiProvider).bulk.renewItems(body: RenewItemsRequest(selection: body));
  container.read(selectionProvider.notifier).clear();
  refreshInventory(container.invalidate);
  container.invalidate(accountsProvider);
  if (context.mounted) showMessage(context, '${plural(done.listings, 'listing')} in line to be renewed.');
});

/// The same for one listing.
Future<void> renewListing(BuildContext context, Listing listing) => attempt(context, () async {
  final itemId = listing.itemId;
  if (itemId == null) return;
  final container = ProviderScope.containerOf(context);
  final done = await container
      .read(apiProvider)
      .bulk
      .renewItems(
        body: RenewItemsRequest(
          selection: ItemSelection(ids: [itemId]),
          listingIds: [listing.id],
        ),
      );
  refreshInventory(container.invalidate);
  container.invalidate(accountsProvider);
  if (!context.mounted) return;
  showMessage(context, done.listings > 0 ? 'In line to be renewed.' : "This listing can't be renewed right now.");
});
