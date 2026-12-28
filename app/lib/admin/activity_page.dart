import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/data.dart';
import '../core/format.dart';
import '../core/marketplaces.dart';
import '../theme.dart';
import '../widgets/buttons.dart';
import '../widgets/page.dart';
import '../widgets/poll.dart';
import '../widgets/recent_list.dart';
import '../widgets/states.dart';
import '../widgets/stickers.dart';

const _filters = <(JobStatus?, String)>[
  (null, 'All'),
  (JobStatus.queued, 'Waiting'),
  (JobStatus.running, 'Running'),
  (JobStatus.failed, 'Failed'),
  (JobStatus.succeeded, 'Finished'),
];

String _jobLabel(String type) => switch (type) {
  'import_listings' => 'Import listings',
  'check_sales' => 'Check for sales',
  'delist' => 'Take a listing down',
  'renew_listings' => 'Renew listings',
  'read_details' => 'Copy listing details',
  'post_listing' => 'List an item',
  'fetch_photo' => 'Download a photo',
  _ => type.replaceAll('_', ' '),
};

/// What OpenVend is doing, and what went wrong.
class ActivityPage extends ConsumerStatefulWidget {
  const ActivityPage({super.key});

  @override
  ConsumerState<ActivityPage> createState() => _ActivityPageState();
}

class _ActivityPageState extends ConsumerState<ActivityPage> {
  JobStatus? _status;

  @override
  Widget build(BuildContext context) => Poll(
    every: const Duration(seconds: 5),
    onTick: () => ref.read(jobsProvider(_status).notifier).poll(),
    child: AppPage(
      title: 'Activity',
      slivers: [
        RecentList(
          value: ref.watch(jobsProvider(_status)),
          onRetry: () => ref.invalidate(jobsProvider(_status)),
          onMore: () => ref.read(jobsProvider(_status).notifier).loadMore(),
          empty: const EmptyState(
            icon: Icons.history,
            title: 'Nothing here',
            message: 'Imports, sales checks and takedowns show up here as they run.',
          ),
          row: (j) => _JobRow(key: ValueKey(j.id), job: j),
        ),
      ],
      children: [
        Wrap(
          spacing: 8,
          runSpacing: 8,
          children: [
            for (final (status, label) in _filters)
              ChoiceChip(
                label: Text(label),
                selected: _status == status,
                onSelected: (_) => setState(() => _status = status),
              ),
          ],
        ),
        const SizedBox(height: 16),
      ],
    ),
  );
}

class _JobRow extends ConsumerWidget {
  const _JobRow({super.key, required this.job});
  final Job job;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final accounts = ref.watch(accountsProvider).value ?? const [];
    final account = accounts.where((a) => a.id == job.accountId).firstOrNull;
    final error = job.error?['message'] as String?;
    final retrying = job.status == JobStatus.queued && job.attempts > 0;
    final (color, status) = switch (job.status) {
      JobStatus.queued when retrying && job.runAfter.isAfter(DateTime.now()) => (
        context.stickers.pending,
        'Trying again at ${dateTime(job.runAfter)}',
      ),
      JobStatus.queued => (context.colors.outline, 'Waiting'),
      JobStatus.running => (context.stickers.pending, 'Running'),
      JobStatus.succeeded => (context.stickers.live, 'Finished'),
      JobStatus.failed => (context.stickers.sold, 'Failed'),
      _ => (context.colors.outline, 'Cancelled'),
    };
    final jobs = ref.read(apiProvider).jobs;
    Future<void> act(Future<Job> Function() action) async {
      await action();
      ref.invalidate(jobsProvider);
    }

    return ListTile(
      contentPadding: const EdgeInsets.fromLTRB(16, 6, 8, 6),
      title: Text(
        [
          _jobLabel(job.type),
          if (account != null) ref.watch(marketsProvider).fullAccount(account.marketplace, account.label),
        ].join(', '),
      ),
      subtitle: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        spacing: 4,
        children: [
          const SizedBox.shrink(),
          Wrap(
            spacing: 12,
            runSpacing: 2,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              StatusDot(color: color, label: status),
              Text(ago(job.finishedAt ?? job.startedAt ?? job.createdAt), style: context.text.bodySmall),
              if (job.attempts > 1) Text('${job.attempts} attempts', style: context.text.bodySmall),
            ],
          ),
          if (error != null && job.status != JobStatus.succeeded)
            SelectableText(error, style: context.text.bodySmall?.copyWith(color: context.colors.error)),
        ],
      ),
      trailing: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (job.itemId != null)
            IconButton(
              tooltip: 'Open item',
              icon: const Icon(Icons.sell_outlined, size: 20),
              onPressed: () => context.go('/items/${job.itemId}'),
            ),
          if (job.status == JobStatus.failed || job.status == JobStatus.cancelled)
            AsyncButton(
              label: 'Try again',
              kind: ButtonKind.text,
              onPressed: () => act(() => jobs.retryJob(id: job.id)),
            ),
          if (job.status == JobStatus.queued)
            AsyncButton(
              label: 'Cancel',
              kind: ButtonKind.text,
              onPressed: () => act(() => jobs.cancelJob(id: job.id)),
            ),
        ],
      ),
    );
  }
}
