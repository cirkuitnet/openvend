import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/data.dart';
import '../core/format.dart';
import '../theme.dart';
import '../widgets/buttons.dart';
import '../widgets/page.dart';
import '../widgets/states.dart';

enum _Urgency { now, soon, info }

(String, IconData, _Urgency) _describe(String kind) => switch (kind) {
  'double_sale' => ('Sold twice', Icons.priority_high, _Urgency.now),
  'delist_failed' => ("Couldn't take a listing down", Icons.error_outline, _Urgency.now),
  'manual_delist' => ('Take this listing down yourself', Icons.back_hand_outlined, _Urgency.now),
  'listing_for_sold_item' => ('A sold item is still listed', Icons.error_outline, _Urgency.now),
  'auth_required' => ('Sign in to a marketplace again', Icons.key_outlined, _Urgency.soon),
  'checkpoint' => ('A marketplace wants to check on you', Icons.gpp_maybe_outlined, _Urgency.soon),
  'posting_setup' => ('Finish the marketplace settings', Icons.tune, _Urgency.soon),
  'post_failed' => ("Couldn't list an item", Icons.error_outline, _Urgency.soon),
  'renew_failed' => ("Couldn't renew listings", Icons.autorenew, _Urgency.info),
  'unmatched_sale' => ("A sale OpenVend can't place", Icons.help_outline, _Urgency.soon),
  'sale_cancelled' => ('Order cancelled', Icons.undo, _Urgency.soon),
  'import_review' => ('Listings to review', Icons.rule, _Urgency.info),
  'job_failed' => ('A task failed', Icons.error_outline, _Urgency.info),
  _ => ('Notice', Icons.info_outline, _Urgency.info),
};

class AlertsPage extends ConsumerStatefulWidget {
  const AlertsPage({super.key});

  @override
  ConsumerState<AlertsPage> createState() => _AlertsPageState();
}

class _AlertsPageState extends ConsumerState<AlertsPage> {
  bool _resolved = false;

  @override
  Widget build(BuildContext context) => AppPage(
    title: 'Alerts',
    actions: [
      TextButton(
        onPressed: () => setState(() => _resolved = !_resolved),
        child: Text(_resolved ? 'Only open alerts' : 'Show finished'),
      ),
    ],
    children: [
      AsyncView(
        value: ref.watch(alertsProvider(_resolved)),
        onRetry: () => ref.invalidate(alertsProvider),
        builder: (alerts) => alerts.isEmpty
            ? const EmptyState(
                icon: Icons.notifications_none,
                title: 'Nothing needs you',
                message: 'OpenVend tells you here when it needs a hand: a sign-in that expired, or a listing it can\'t take down.',
              )
            : Column(
                spacing: 12,
                children: [for (final a in alerts) _AlertCard(key: ValueKey(a.id), alert: a)],
              ),
      ),
    ],
  );
}

class _AlertCard extends ConsumerWidget {
  const _AlertCard({super.key, required this.alert});
  final Alert alert;

  (String, String)? get _destination => switch (alert.kind) {
    'import_review' => ('Review listings', '/review'),
    'unmatched_sale' when alert.listingId != null => ('Review listings', '/review'),
    'auth_required' || 'checkpoint' => ('Go to marketplaces', '/marketplaces'),
    'posting_setup' when alert.accountId != null => ('Open settings', '/marketplaces/${alert.accountId}'),
    _ when alert.itemId != null => ('Open item', '/items/${alert.itemId}'),
    'job_failed' => ('See activity', '/activity'),
    _ => null,
  };

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final (title, icon, urgency) = _describe(alert.kind);
    final done = alert.resolvedAt != null;
    final (background, foreground) = done
        ? (context.stickers.idle, context.stickers.onIdle)
        : switch (urgency) {
            _Urgency.now => (context.stickers.sold, context.stickers.onSold),
            _Urgency.soon => (context.stickers.price, context.stickers.onPrice),
            _Urgency.info => (context.stickers.idle, context.stickers.onIdle),
          };
    final destination = _destination;
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Container(
              width: 36,
              height: 36,
              decoration: BoxDecoration(color: background, shape: BoxShape.circle),
              child: Icon(icon, size: 20, color: foreground),
            ),
            const SizedBox(width: 14),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                spacing: 4,
                children: [
                  Text(title, style: context.text.titleMedium),
                  SelectableText(alert.message, style: context.text.bodyMedium),
                  Text(done ? 'Done ${ago(alert.resolvedAt!)}' : ago(alert.createdAt), style: context.text.bodySmall),
                  if (!done)
                    Padding(
                      padding: const EdgeInsets.only(top: 8),
                      child: Wrap(
                        spacing: 8,
                        runSpacing: 8,
                        children: [
                          if (destination != null)
                            OutlinedButton(onPressed: () => context.go(destination.$2), child: Text(destination.$1)),
                          AsyncButton(
                            label: 'Done',
                            icon: Icons.check,
                            kind: ButtonKind.text,
                            onPressed: () async {
                              await ref.read(apiProvider).alerts.resolveAlert(id: alert.id);
                              ref
                                ..invalidate(alertsProvider)
                                ..invalidate(statsProvider);
                            },
                          ),
                        ],
                      ),
                    ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}
