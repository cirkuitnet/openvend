import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/data.dart';
import '../core/format.dart';
import '../core/marketplaces.dart';
import '../theme.dart';
import '../widgets/buttons.dart';
import '../widgets/round_tick.dart';
import '../widgets/states.dart';
import 'selection.dart';

Future<void> showListOn(BuildContext context) => showModalBottomSheet<void>(
  context: context,
  useRootNavigator: true,
  isScrollControlled: true,
  builder: (sheet) => SafeArea(
    child: Padding(
      padding: const EdgeInsets.fromLTRB(16, 24, 16, 16),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(8, 0, 8, 12),
            child: Text('List on', style: sheet.text.headlineSmall),
          ),
          const Divider(),
          Flexible(child: ListOn(onDone: () => Navigator.pop(sheet))),
        ],
      ),
    ),
  ),
);

/// Which marketplaces to list the selected items on. All of them, unless someone unticks one.
class ListOn extends ConsumerStatefulWidget {
  const ListOn({super.key, required this.onDone});
  final VoidCallback onDone;

  @override
  ConsumerState<ListOn> createState() => _ListOnState();
}

class _ListOnState extends ConsumerState<ListOn> {
  final _unticked = <String>{};

  bool _canTick(SelectionAccount a) => a.toList > 0 && a.hold != PostingHold.off;

  Future<void> _list(Selection selection, List<String> accountIds) async {
    // This is gone once the selection is.
    final container = ProviderScope.containerOf(context);
    final messenger = ScaffoldMessenger.of(context);
    final done = await container
        .read(apiProvider)
        .bulk
        .listItemsOn(
          body: ListItemsOnRequest(selection: selection.toRequest(), accountIds: accountIds),
        );
    widget.onDone();
    container.read(selectionProvider.notifier).clear();
    refreshInventory(container.invalidate);
    // How many wait on each account.
    container.invalidate(accountsProvider);
    messenger
      ..hideCurrentSnackBar()
      ..showSnackBar(
        SnackBar(
          content: Text(
            [
              '${plural(done.listings, 'listing')} in line.',
              if (done.skipped > 0) '${count(done.skipped)} left out.',
            ].join(' '),
          ),
          persist: false,
        ),
      );
  }

  @override
  Widget build(BuildContext context) {
    final selection = ref.watch(selectionProvider);
    if (selection == null) return const SizedBox.shrink();
    final summary = ref.watch(selectionSummaryProvider(selection));
    return AsyncView(
      value: summary,
      onRetry: () => ref.invalidate(selectionSummaryProvider(selection)),
      builder: (summary) {
        final accounts = summary.accounts.where((a) => a.canList).toList();
        if (accounts.isEmpty) {
          return Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            spacing: 12,
            children: [
              const Padding(padding: EdgeInsets.all(12), child: Text('No marketplace can list items yet.')),
              FilledButton(
                onPressed: () {
                  widget.onDone();
                  context.go('/marketplaces');
                },
                child: const Text('Go to marketplaces'),
              ),
            ],
          );
        }
        final ticked = [
          for (final a in accounts)
            if (_canTick(a) && !_unticked.contains(a.accountId)) a.accountId,
        ];
        return Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Flexible(
              child: SingleChildScrollView(
                child: Column(
                  children: [
                    for (final a in accounts)
                      _AccountRow(
                        a,
                        ticked: ticked.contains(a.accountId),
                        onTap: _canTick(a)
                            ? () => setState(() => _unticked.remove(a.accountId) ? null : _unticked.add(a.accountId))
                            : null,
                      ),
                  ],
                ),
              ),
            ),
            const SizedBox(height: 12),
            AsyncButton(label: 'List', onPressed: ticked.isEmpty ? null : () => _list(selection, ticked)),
          ],
        );
      },
    );
  }
}

class _AccountRow extends ConsumerWidget {
  const _AccountRow(this.account, {required this.ticked, required this.onTap});
  final SelectionAccount account;
  final bool ticked;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final a = account;
    final markets = ref.watch(marketsProvider);
    final name = markets.account(
      ref.watch(accountsProvider).value ?? const [],
      id: a.accountId,
      marketplace: a.marketplace,
      label: a.label,
    );
    final hold = holdReason(a.hold, markets[a.marketplace]);
    final counts = [
      if (a.toList > 0) plural(a.toList, 'item'),
      if (a.alreadyUp > 0) '${count(a.alreadyUp)} already up',
      if (a.endedBefore > 0) '${count(a.endedBefore)} listed before',
      if (a.notForSale > 0) '${count(a.notForSale)} not for sale',
      if (a.mayBeUp > 0) '${count(a.mayBeUp)} to check',
    ].join(', ');
    final quiet = context.text.bodyMedium?.copyWith(color: context.colors.onSurfaceVariant);
    return Semantics(
      container: true,
      checked: ticked,
      enabled: onTap != null,
      child: InkWell(
        borderRadius: BorderRadius.circular(8),
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 14),
          child: Row(
            children: [
              Opacity(
                opacity: onTap == null ? 0.4 : 1,
                child: RoundTick(value: ticked, onChanged: null, label: name),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      spacing: 12,
                      children: [
                        // The counts wrap before a long name does.
                        ConstrainedBox(
                          constraints: const BoxConstraints(maxWidth: 150),
                          child: Text(name, style: context.text.bodyLarge?.copyWith(fontWeight: FontWeight.w600)),
                        ),
                        Expanded(
                          child: Text(counts, style: quiet, textAlign: TextAlign.end),
                        ),
                      ],
                    ),
                    if (hold != null) Text(hold, style: context.text.bodySmall),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
