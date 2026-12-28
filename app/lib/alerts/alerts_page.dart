import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/data.dart';
import '../core/format.dart';
import '../theme.dart';
import '../widgets/buttons.dart';
import '../widgets/page.dart';
import '../widgets/recent_list.dart';
import '../widgets/states.dart';
import 'alert_kinds.dart';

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
    slivers: [
      RecentList(
        value: ref.watch(alertListProvider(_resolved)),
        onRetry: () => ref.invalidate(alertListProvider(_resolved)),
        onMore: () => ref.read(alertListProvider(_resolved).notifier).loadMore(),
        gap: 12,
        empty: const EmptyState(
          icon: Icons.notifications_none,
          title: 'Nothing needs you',
          message:
              'OpenVend tells you here when it needs a hand: a sign-in that expired, or a listing it can\'t take down.',
        ),
        row: (a) => _AlertCard(key: ValueKey(a.id), alert: a),
      ),
    ],
  );
}

class _AlertCard extends ConsumerWidget {
  const _AlertCard({super.key, required this.alert});
  final Alert alert;

  void _refresh(WidgetRef ref) => ref
    ..invalidate(alertsProvider)
    ..invalidate(alertListProvider)
    ..invalidate(statsProvider);

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final (title, icon, urgency) = describeAlert(alert.kind);
    final done = alert.resolvedAt != null;
    final (background, foreground) = done
        ? (context.stickers.idle, context.stickers.onIdle)
        : switch (urgency) {
            AlertUrgency.now => (context.stickers.sold, context.stickers.onSold),
            AlertUrgency.soon => (context.stickers.price, context.stickers.onPrice),
            AlertUrgency.info => (context.stickers.idle, context.stickers.onIdle),
          };
    final destination = alertDestination(alert);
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
                          if (alert.kind == 'delist_failed' && alert.jobId != null)
                            AsyncButton(
                              label: 'Try again',
                              kind: ButtonKind.outlined,
                              onPressed: () async {
                                await ref.read(apiProvider).jobs.retryJob(id: alert.jobId!);
                                _refresh(ref);
                                if (context.mounted) {
                                  showMessage(context, 'Trying again. You get a new alert if it fails.');
                                }
                              },
                            ),
                          if (destination != null)
                            OutlinedButton(onPressed: () => context.go(destination.$2), child: Text(destination.$1)),
                          AsyncButton(
                            label: 'Done',
                            icon: Icons.check,
                            kind: ButtonKind.text,
                            onPressed: () async {
                              await ref.read(apiProvider).alerts.resolveAlert(id: alert.id);
                              _refresh(ref);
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
