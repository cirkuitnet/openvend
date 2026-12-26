import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';
import 'package:url_launcher/url_launcher.dart';

import '../core/api.dart';
import '../core/data.dart';
import '../core/marketplaces.dart';
import '../widgets/buttons.dart';
import '../widgets/states.dart';

/// A listing failed so late that it may be there. Only someone who looks can tell.
Future<void> checkListing(
  BuildContext context, {
  required String itemId,
  required String title,
  required String accountId,
  required String marketplace,
}) async {
  final isUp = await showDialog<bool>(
    context: context,
    builder: (_) => _CheckDialog(itemId: itemId, title: title, accountId: accountId, marketplace: marketplace),
  );
  if (isUp == null || !context.mounted) return;
  showMessage(context, isUp ? 'Good. The next import adds the listing here.' : 'Back in line.');
}

class _CheckDialog extends ConsumerWidget {
  const _CheckDialog({required this.itemId, required this.title, required this.accountId, required this.marketplace});
  final String itemId;
  final String title;
  final String accountId;
  final String marketplace;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final markets = ref.watch(marketsProvider);
    final name = markets.name(marketplace);
    final page = markets[marketplace]?.listingsUrl;
    Future<void> settle(bool isUp) async {
      final container = ProviderScope.containerOf(context);
      await container
          .read(apiProvider)
          .toFix
          .settleListing(
            id: itemId,
            body: SettleListingRequest(accountId: accountId, isUp: isUp),
          );
      refreshInventory(container.invalidate);
      if (context.mounted) Navigator.pop(context, isUp);
    }

    return AlertDialog(
      title: Text('Is it up on $name?'),
      content: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 400),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          spacing: 16,
          children: [
            Text('OpenVend lost track while listing it. Look for "$title" among your listings.'),
            if (page != null)
              OutlinedButton.icon(
                onPressed: () => launchUrl(Uri.parse(page), mode: LaunchMode.externalApplication),
                icon: const Icon(Icons.open_in_new, size: 18),
                label: Text('Open $name'),
              ),
          ],
        ),
      ),
      actions: [
        AsyncButton(label: 'No, list it again', kind: ButtonKind.text, onPressed: () => settle(false)),
        AsyncButton(label: "Yes, it's up", onPressed: () => settle(true)),
      ],
    );
  }
}
