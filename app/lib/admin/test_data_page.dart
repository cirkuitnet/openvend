import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/data.dart';
import '../theme.dart';
import '../widgets/buttons.dart';
import '../widgets/dialogs.dart';
import '../widgets/info_tip.dart';
import '../widgets/page.dart';
import '../widgets/states.dart';

/// Only on a server in dev mode.
class TestDataPage extends ConsumerWidget {
  const TestDataPage({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    void refresh() {
      refreshInventory(ref.invalidate);
      ref
        ..invalidate(accountsProvider)
        ..invalidate(jobsProvider)
        ..invalidate(importsProvider);
    }

    return AppPage(
      title: 'Test data',
      intro: "Nothing here is real. eBay is eBay's sandbox. Facebook and Mercari are stand-ins that run next to this server.",
      maxWidth: 560,
      children: [
        RowsCard(
          children: [
            _Row(
              title: 'Sample items',
              tip: 'Made-up items with photos: drafts, a sold one, a duplicate, one without a photo.',
              button: AsyncButton(
                label: 'Add',
                kind: ButtonKind.outlined,
                onPressed: () async {
                  final result = await ref.read(apiProvider).dev.addSampleItems();
                  refresh();
                  if (context.mounted) showMessage(context, '${result.added} items added');
                },
              ),
            ),
            _Row(
              title: 'Wipe everything',
              tip: 'Users, settings and connected marketplaces stay. Listings on them stay up too, and the next import brings them back.',
              button: OutlinedButton(
                onPressed: () async {
                  final sure = await confirm(
                    context,
                    title: 'Wipe everything?',
                    message: 'This deletes all items, photos, listings, sales and alerts on this dev server.',
                    action: 'Wipe',
                    destructive: true,
                  );
                  if (!sure || !context.mounted) return;
                  final wiped = await attempt(context, () => ref.read(apiProvider).dev.wipeTestData());
                  refresh();
                  if (wiped && context.mounted) showMessage(context, 'Everything is wiped');
                },
                child: const Text('Wipe'),
              ),
            ),
          ],
        ),
      ],
    );
  }
}

class _Row extends StatelessWidget {
  const _Row({required this.title, required this.tip, required this.button});
  final String title;
  final String tip;
  final Widget button;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.fromLTRB(16, 10, 16, 10),
    child: Row(
      children: [
        Expanded(child: Text(title, style: context.text.bodyLarge)),
        InfoTip(tip),
        const SizedBox(width: 4),
        button,
      ],
    ),
  );
}
