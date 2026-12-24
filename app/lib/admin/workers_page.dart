import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/clipboard.dart';
import '../core/data.dart';
import '../core/errors.dart';
import '../core/format.dart';
import '../theme.dart';
import '../widgets/dialogs.dart';
import '../widgets/page.dart';
import '../widgets/states.dart';
import '../widgets/stickers.dart';

class WorkersPage extends ConsumerWidget {
  const WorkersPage({super.key});

  Future<void> _add(BuildContext context, WidgetRef ref) async {
    final registered = await showDialog<RegisteredWorker>(context: context, builder: (_) => const _AddWorkerDialog());
    if (registered == null || !context.mounted) return;
    ref.invalidate(workersProvider);
    await showDialog<void>(context: context, barrierDismissible: false, builder: (_) => _TokenDialog(registered));
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) => AppPage(
    title: 'Workers',
    intro:
        "Workers handle marketplaces without an official API, like Facebook, in a real browser that you've signed in to. "
        'OpenVend comes with one that sets itself up. Add another only to run it on a different computer.',
    actions: [
      FilledButton.icon(
        onPressed: () => _add(context, ref),
        icon: const Icon(Icons.add, size: 18),
        label: const Text('Add worker'),
      ),
    ],
    children: [
      AsyncView(
        value: ref.watch(workersProvider),
        onRetry: () => ref.invalidate(workersProvider),
        builder: (all) {
          final workers = all.where((w) => w.revokedAt == null).toList();
          return workers.isEmpty
              ? const EmptyState(
                  icon: Icons.dns_outlined,
                  title: 'No workers yet',
                  message: "The one that comes with OpenVend shows up here by itself once it runs. You don't need one for eBay.",
                )
              : RowsCard(
                  children: [for (final w in workers) _WorkerRow(key: ValueKey(w.id), worker: w)],
                );
        },
      ),
    ],
  );
}

class _WorkerRow extends ConsumerWidget {
  const _WorkerRow({super.key, required this.worker});
  final Worker worker;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final accounts = ref.watch(accountsProvider).value ?? const [];
    final seen = worker.lastSeenAt;
    final online = workerOnline(worker);
    final scope = worker.accountIds == null
        ? 'All accounts'
        : accounts.where((a) => worker.accountIds!.contains(a.id)).map((a) => a.label).join(', ');
    return ListTile(
      contentPadding: const EdgeInsets.fromLTRB(16, 8, 8, 8),
      title: Text(worker.name),
      subtitle: Padding(
        padding: const EdgeInsets.only(top: 4),
        child: Wrap(
          spacing: 12,
          runSpacing: 4,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            StatusDot(
              color: online ? context.stickers.live : context.colors.outline,
              label: seen == null
                  ? 'Never connected'
                  : online
                  ? 'Online'
                  : 'Last seen ${ago(seen)}',
            ),
            Text(
              worker.kind == WorkerKind.extension2 ? 'Browser extension' : 'Browser worker',
              style: context.text.bodySmall,
            ),
            Text(scope.isEmpty ? 'Accounts removed' : scope, style: context.text.bodySmall),
          ],
        ),
      ),
      trailing: TextButton(
        onPressed: () async {
          final ok = await confirm(
            context,
            title: 'Remove ${worker.name}?',
            message: 'Its token stops working right away. To use it again, add it as a new worker.',
            action: 'Remove worker',
            destructive: true,
          );
          if (!ok || !context.mounted) return;
          await attempt(context, () async {
            await ref.read(apiProvider).workers.revokeWorker(id: worker.id);
            ref.invalidate(workersProvider);
          });
        },
        child: const Text('Remove'),
      ),
    );
  }
}

class _AddWorkerDialog extends ConsumerStatefulWidget {
  const _AddWorkerDialog();

  @override
  ConsumerState<_AddWorkerDialog> createState() => _AddWorkerDialogState();
}

class _AddWorkerDialogState extends ConsumerState<_AddWorkerDialog> {
  late final _name = TextEditingController(text: _suggest(WorkerKind.browser));
  WorkerKind _kind = WorkerKind.browser;
  bool _everyAccount = true;
  final _accounts = <String>{};

  String _suggest(WorkerKind kind) => uniqueName(
    kind == WorkerKind.browser ? 'Browser worker' : 'Browser extension',
    (ref.read(workersProvider).value ?? const []).where((w) => w.revokedAt == null).map((w) => w.name),
  );

  @override
  void dispose() {
    _name.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final marketplaces = ref.watch(marketplacesProvider).value ?? const [];
    final accounts = (ref.watch(accountsProvider).value ?? const <Account>[])
        .where((a) => marketplaces.any((m) => m.id == a.marketplace && m.executor == Executor.worker))
        .toList();
    return FormDialog<RegisteredWorker>(
      title: 'Add worker',
      submitLabel: 'Create token',
      onSubmit: () {
        if (!_everyAccount && _accounts.isEmpty) throw const UserError('Pick at least one account.');
        return ref
            .read(apiProvider)
            .workers
            .createWorker(
              body: CreateWorkerRequest(
                name: _name.text.trim(),
                kind: _kind,
                accountIds: _everyAccount ? null : _accounts.toList(),
              ),
            );
      },
      children: [
        Field(_name, 'Name', required: true, autofocus: true),
        RadioGroup<WorkerKind>(
          groupValue: _kind,
          onChanged: (v) => setState(() {
            // Follow the kind unless they typed a name of their own.
            if (_name.text == _suggest(_kind)) _name.text = _suggest(v!);
            _kind = v!;
          }),
          child: const Column(
            children: [
              RadioListTile<WorkerKind>(
                contentPadding: EdgeInsets.zero,
                value: WorkerKind.browser,
                title: Text('Browser worker'),
                subtitle: Text('Runs in Docker, always on'),
              ),
              RadioListTile<WorkerKind>(
                contentPadding: EdgeInsets.zero,
                value: WorkerKind.extension2,
                title: Text('Browser extension'),
                subtitle: Text('Runs in your own browser while it is open'),
              ),
            ],
          ),
        ),
        if (accounts.isNotEmpty)
          Column(
            children: [
              SwitchListTile(
                contentPadding: EdgeInsets.zero,
                title: const Text('Can use every account'),
                value: _everyAccount,
                onChanged: (v) => setState(() => _everyAccount = v),
              ),
              if (!_everyAccount)
                for (final a in accounts)
                  CheckboxListTile(
                    contentPadding: EdgeInsets.zero,
                    title: Text(a.label),
                    value: _accounts.contains(a.id),
                    onChanged: (v) => setState(() => v! ? _accounts.add(a.id) : _accounts.remove(a.id)),
                  ),
            ],
          ),
      ],
    );
  }
}

class _TokenDialog extends StatelessWidget {
  const _TokenDialog(this.registered);
  final RegisteredWorker registered;

  @override
  Widget build(BuildContext context) => AlertDialog(
    title: Text('Token for ${registered.worker.name}'),
    content: SizedBox(
      width: 420,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        spacing: 16,
        children: [
          const Text(
            "Copy it into the worker's settings now. OpenVend keeps only a fingerprint and can't show it again.",
          ),
          Container(
            padding: const EdgeInsets.all(12),
            decoration: BoxDecoration(
              color: context.colors.surfaceContainerHighest,
              borderRadius: BorderRadius.circular(8),
            ),
            child: SelectableText(
              registered.token,
              style: const TextStyle(fontFamily: 'monospace', fontFamilyFallback: ['Menlo', 'Consolas'], fontSize: 13),
            ),
          ),
        ],
      ),
    ),
    actions: [
      TextButton(onPressed: () => Navigator.pop(context), child: const Text('Close')),
      FilledButton.icon(
        onPressed: () => attempt(context, () async {
          await copyText(registered.token);
          if (context.mounted) showMessage(context, 'Token copied.');
        }),
        icon: const Icon(Icons.copy, size: 18),
        label: const Text('Copy token'),
      ),
    ],
  );
}
