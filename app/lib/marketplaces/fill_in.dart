import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/data.dart';
import '../core/marketplaces.dart';
import 'special.dart';

/// Whether [fillInDetails] can settle what a marketplace asks about an item.
bool canFillIn(String marketplace) => specialMarketplaces[marketplace]?.askDetails != null;

/// Asks what a marketplace found missing when it turned an item down, and puts the item back in line there.
Future<void> fillInDetails(
  BuildContext context, {
  required String itemId,
  required String accountId,
  required String marketplace,
}) async {
  // What asked for this may be gone from the screen by the time it is saved.
  final container = ProviderScope.containerOf(context);
  final items = container.read(apiProvider).items;
  final item = await items.getItem(id: itemId);
  if (!context.mounted) return;
  final here = item.marketplaces.where((m) => m.accountId == accountId).firstOrNull;
  final messenger = ScaffoldMessenger.of(context);
  final name = container.read(marketsProvider).name(marketplace);
  final done = await specialMarketplaces[marketplace]!.askDetails!(
    context,
    marketplace,
    (
      id: itemId,
      title: here?.ownTitle ?? item.title,
      description: here?.ownDescription ?? item.description,
      brand: item.brand,
      size: item.size,
      condition: item.condition,
      category: item.category,
    ),
    PostingDetailsInput.fromJson(here?.details.toJson() ?? const {}),
    onSave: (answers) => items.updateItem(
      id: itemId,
      body: ItemPatch(
        marketplaces: [MarketplaceChoice(accountId: accountId, enabled: true, details: answers.details)],
      ),
    ),
  );
  if (done == null) return;
  refreshInventory(container.invalidate);
  messenger
    ..hideCurrentSnackBar()
    ..showSnackBar(SnackBar(content: Text('OpenVend tries $name again.'), persist: false));
}
