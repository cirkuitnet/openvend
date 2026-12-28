import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';

import '../alerts/alert_kinds.dart';
import '../core/api.dart';
import '../core/data.dart';
import '../core/format.dart' hide count;
import '../core/format.dart' as format show count;
import '../theme.dart';
import '../widgets/dialogs.dart';
import '../widgets/page.dart';
import '../widgets/states.dart';

/// Alerts that something else on Home already says: the sales check, and Review.
const _saidElsewhere = {'auth_required', 'checkpoint', 'import_review'};

/// In place of "nothing to do" while the server doesn't answer.
const notKnown = 'Not known right now';

/// Urgent ones get a row each, up to this many.
const _rowEach = 3;

/// Everything that waits for a person, the most urgent first. Nothing without something to do.
class ToDo extends ConsumerWidget {
  const ToDo({super.key, required this.connected, required this.lost});

  /// Is there a marketplace account at all?
  final bool connected;

  /// The server didn't answer the last time, so nothing here is certain.
  final bool lost;

  Future<void> _renew(BuildContext context, int listings) async {
    final container = ProviderScope.containerOf(context);
    final ok = await confirm(
      context,
      title: 'Renew ${plural(listings, 'listing')}?',
      message: 'This moves them back up, a few at a time.',
      action: 'Renew',
    );
    if (!ok || !context.mounted) return;
    await attempt(context, () async {
      final done = await container.read(apiProvider).listings.renewDue();
      refreshInventory(container.invalidate);
      if (context.mounted) showMessage(context, '${plural(done.listings, 'listing')} in line to be renewed.');
    });
  }

  Widget _waitFor(AsyncValue<Object?> value, VoidCallback retry) => lost
      // Said above, with a way to try again.
      ? const RowsCard(children: [ListTile(minTileHeight: 64, title: Text(notKnown))])
      : AsyncView(value: value, onRetry: retry, builder: (_) => const SizedBox.shrink());

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final stats = ref.watch(statsProvider);
    final open = ref.watch(alertsProvider(false));
    // Only says "All caught up" when it knows.
    if (!stats.hasValue) return _waitFor(stats, () => ref.invalidate(statsProvider));
    if (!open.hasValue) return _waitFor(open, () => ref.invalidate(alertsProvider));
    final counts = stats.requireValue;
    final alerts = [
      for (final a in open.requireValue)
        if (!_saidElsewhere.contains(a.kind)) a,
    ];
    final urgent = alerts.where((a) => describeAlert(a.kind).$3 == AlertUrgency.now).take(_rowEach).toList();
    final others = alerts.length - urgent.length;
    final review = counts.listingsNeedingReview + counts.possibleDuplicates;
    final s = context.stickers;
    final yellow = (s.price, s.onPrice);
    final gray = (s.idle, s.onIdle);
    final rows = [
      if (!connected)
        _Row(
          icon: Icons.storefront_outlined,
          colors: yellow,
          title: 'Connect a marketplace',
          onTap: () => context.go('/marketplaces'),
        ),
      if (counts.itemsByStatus.values.every((n) => n == 0))
        _Row(
          icon: Icons.sell_outlined,
          colors: gray,
          title: 'Add your first item',
          onTap: () => context.go('/items/new'),
        ),
      for (final alert in urgent)
        _Row(
          icon: describeAlert(alert.kind).$2,
          colors: (s.sold, s.onSold),
          title: describeAlert(alert.kind).$1,
          detail: alert.message,
          onTap: () => context.go('/alerts'),
        ),
      if (others > 0)
        _Row(
          icon: Icons.notifications_outlined,
          colors: yellow,
          title: urgent.isEmpty ? 'Alerts' : 'More alerts',
          count: others,
          onTap: () => context.go('/alerts'),
        ),
      if (counts.itemsToFix > 0)
        _Row(
          icon: Icons.build_outlined,
          colors: yellow,
          title: 'Fix items',
          count: counts.itemsToFix,
          onTap: () {
            ref.read(itemsQueryProvider.notifier).startToFix();
            context.go('/items');
          },
        ),
      if (review > 0)
        _Row(
          icon: Icons.rule,
          colors: gray,
          title: 'Review listings',
          count: review,
          onTap: () => context.go('/review'),
        ),
      if (counts.listingsToRenew > 0)
        _Row(
          icon: Icons.autorenew,
          colors: gray,
          title: 'Renew listings',
          count: counts.listingsToRenew,
          onTap: () => _renew(context, counts.listingsToRenew),
        ),
    ];
    return RowsCard(
      children: rows.isEmpty
          ? [
              ListTile(
                minTileHeight: 64,
                leading: lost ? null : Icon(Icons.check, color: s.live),
                title: Text(lost ? notKnown : 'All caught up'),
              ),
            ]
          : rows,
    );
  }
}

class _Row extends StatelessWidget {
  const _Row({
    required this.icon,
    required this.colors,
    required this.title,
    required this.onTap,
    this.detail,
    this.count,
  });
  final IconData icon;

  /// Behind the icon, and the icon itself.
  final (Color, Color) colors;
  final String title;
  final String? detail;
  final int? count;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) => ListTile(
    minTileHeight: 64,
    leading: Container(
      width: 40,
      height: 40,
      decoration: BoxDecoration(color: colors.$1, shape: BoxShape.circle),
      child: Icon(icon, size: 22, color: colors.$2),
    ),
    title: Text(title),
    subtitle: detail == null ? null : Text(detail!, maxLines: 2, overflow: TextOverflow.ellipsis),
    trailing: Row(
      mainAxisSize: MainAxisSize.min,
      spacing: 8,
      children: [
        if (count case final n?) Text(format.count(n), style: context.text.titleMedium),
        const Icon(Icons.chevron_right),
      ],
    ),
    onTap: onTap,
  );
}
