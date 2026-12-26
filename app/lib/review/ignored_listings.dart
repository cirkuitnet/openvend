import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/data.dart';
import '../core/format.dart';
import '../core/marketplaces.dart';
import '../widgets/buttons.dart';
import '../widgets/page.dart';
import '../widgets/states.dart';

class IgnoredListings extends ConsumerWidget {
  const IgnoredListings({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) => AsyncView(
    value: ref.watch(ignoredListingsProvider),
    onRetry: () => ref.invalidate(ignoredListingsProvider),
    builder: (listings) => listings.isEmpty
        ? const EmptyState(
            icon: Icons.visibility_off_outlined,
            title: 'Nothing ignored',
            message: 'Listings you ignore are kept here.',
          )
        : RowsCard(
            children: [
              for (final l in listings)
                ListTile(
                  title: Text(l.title),
                  subtitle: Text(
                    '${ref.watch(marketsProvider).name(l.marketplace)} ${money(l.priceCents, l.currency)}',
                  ),
                  trailing: AsyncButton(
                    label: 'Review again',
                    kind: ButtonKind.text,
                    onPressed: () async {
                      await ref.read(apiProvider).listings.unlinkListing(id: l.id);
                      refreshInventory(ref.invalidate);
                    },
                  ),
                ),
            ],
          ),
  );
}
