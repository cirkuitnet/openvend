import 'package:file_selector/file_selector.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';
import 'package:url_launcher/url_launcher.dart';

import '../core/api.dart';
import '../core/push.dart';
import '../core/push_phone.dart';
import '../core/session.dart';
import '../theme.dart';
import '../widgets/buttons.dart';
import '../widgets/dialogs.dart';
import '../widgets/info_tip.dart';
import '../widgets/page.dart';
import '../widgets/states.dart';

final _console = Uri.parse('https://console.firebase.google.com');
final _guide = Uri.parse('https://github.com/cirkuitnet/openvend/blob/main/docs/notifications.md');

/// Lets someone pick the key file. Its name and text, or null. Replaced in tests.
final pickKeyFileProvider = Provider<Future<({String name, String text})?> Function()>(
  (_) => () async {
    final file = await openFile(
      acceptedTypeGroups: const [
        XTypeGroup(
          label: 'JSON',
          extensions: ['json'],
          mimeTypes: ['application/json'],
          uniformTypeIdentifiers: ['public.json'],
        ),
      ],
    );
    return file == null ? null : (name: file.name, text: await file.readAsString());
  },
);

/// What this phone hears about, and for admins what makes it possible.
class NotificationsPage extends ConsumerWidget {
  const NotificationsPage({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final admin = ref.watch(currentUserProvider)?.isAdmin ?? false;
    final onPhone = ref.watch(phoneMessagingProvider) != null;
    return AppPage(
      title: 'Notifications',
      maxWidth: 680,
      children: [
        if (onPhone)
          AsyncView(
            value: ref.watch(pushProvider),
            onRetry: () => ref.invalidate(pushProvider),
            builder: (status) => status?.options == null
                // An admin starts with Firebase. Others don't get here.
                ? (admin ? const SizedBox.shrink() : const _Note('Off on this server'))
                : _Switches(status!),
          )
        else
          const _Note('They arrive on your phone. Turn them on in the phone app, under More.'),
        if (admin) ...[
          const SectionTitle('Server'),
          AsyncView(
            value: ref.watch(pushSettingsProvider),
            onRetry: () => ref.invalidate(pushSettingsProvider),
            builder: _Project.new,
          ),
        ],
      ],
    );
  }
}

class _Note extends StatelessWidget {
  const _Note(this.text);
  final String text;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.symmetric(vertical: 8),
    child: Text(text, style: context.text.bodyMedium),
  );
}

class _Switches extends ConsumerStatefulWidget {
  const _Switches(this.status);
  final PushStatus status;

  @override
  ConsumerState<_Switches> createState() => _SwitchesState();
}

class _SwitchesState extends ConsumerState<_Switches> {
  late final AppLifecycleListener _back;

  /// What is being switched, shown at once.
  ({bool? sales, bool? problems})? _pending;

  @override
  void initState() {
    super.initState();
    _back = AppLifecycleListener(onResume: () => ref.read(pushProvider.notifier).checkAllowed().ignore());
  }

  @override
  void dispose() {
    _back.dispose();
    super.dispose();
  }

  /// An iPhone can take a while to sign up.
  Widget? _spinner(bool? switching) => switching == null
      ? null
      : const SizedBox.square(dimension: 18, child: CircularProgressIndicator(strokeWidth: 2.5));

  Future<void> _set({bool? sales, bool? problems}) async {
    setState(() => _pending = (sales: sales, problems: problems));
    await attempt(context, () => ref.read(pushProvider.notifier).set(sales: sales, problems: problems));
    if (!mounted) return;
    setState(() => _pending = null);
    ref.invalidate(pushSettingsProvider);
  }

  @override
  Widget build(BuildContext context) {
    final status = widget.status;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        RowsCard(
          children: [
            if (status.blocked)
              ListTile(
                leading: Icon(Icons.notifications_off_outlined, color: context.colors.error),
                title: const Text('Blocked in phone settings'),
                trailing: FilledButton(
                  onPressed: () => attempt(context, ref.read(pushProvider.notifier).openSettings),
                  child: const Text('Open settings'),
                ),
              ),
            SwitchListTile(
              title: const TipTitle(
                'When something sells',
                'As soon as OpenVend sees it. eBay is checked every few minutes, Mercari and Facebook about once an '
                    'hour. Facebook not at night.',
              ),
              secondary: _spinner(_pending?.sales),
              value: _pending?.sales ?? status.sales,
              onChanged: _pending != null ? null : (on) => _set(sales: on),
            ),
            SwitchListTile(
              title: const TipTitle(
                'When you need to act',
                'An item that sold twice, a sold item that is still up somewhere else, or a marketplace that needs '
                    'you to sign in.',
              ),
              secondary: _spinner(_pending?.problems),
              value: _pending?.problems ?? status.problems,
              onChanged: _pending != null ? null : (on) => _set(problems: on),
            ),
          ],
        ),
        if (status.on && !status.blocked)
          Align(
            alignment: Alignment.centerLeft,
            child: Padding(
              padding: const EdgeInsets.only(top: 8),
              child: AsyncButton(
                label: 'Send a test',
                kind: ButtonKind.text,
                onPressed: () async {
                  await ref.read(pushProvider.notifier).sendTest();
                  if (context.mounted) showMessage(context, 'Test sent.');
                },
              ),
            ),
          ),
      ],
    );
  }
}

/// The server's Firebase project.
class _Project extends ConsumerWidget {
  const _Project(this.settings);
  final PushSettings settings;

  void _refresh(WidgetRef ref) => ref
    ..invalidate(pushSettingsProvider)
    ..invalidate(pushProvider);

  Future<void> _connect(BuildContext context, WidgetRef ref) async {
    final done = await showDialog<bool>(
      context: context,
      barrierDismissible: false,
      builder: (_) => const _ConnectDialog(),
    );
    if (done == null) return;
    _refresh(ref);
    if (context.mounted) showMessage(context, 'Firebase is connected.');
  }

  Future<void> _remove(BuildContext context, WidgetRef ref) async {
    final ok = await confirm(
      context,
      title: 'Turn off for everyone?',
      message: 'All phones stop getting notifications. To turn them on again, you need the key file.',
      action: 'Turn off',
      destructive: true,
    );
    if (!ok || !context.mounted) return;
    await attempt(context, () async {
      await ref.read(apiProvider).push.removePush();
      _refresh(ref);
    });
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final project = settings.projectId;
    if (project == null) {
      return RowsCard(
        children: [
          ListTile(
            leading: const Icon(Icons.cloud_outlined),
            title: const TipTitle(
              'Firebase',
              'Google’s free service that delivers notifications to Android phones and iPhones. You use a project of '
                  'your own. Item titles and prices in notifications pass through Google, and Apple for iPhones.',
            ),
            subtitle: const Text('Not connected'),
            trailing: FilledButton(onPressed: () => _connect(context, ref), child: const Text('Connect')),
          ),
        ],
      );
    }
    final phones = <String, List<String>>{};
    for (final p in settings.phones) {
      (phones[p.userName] ??= []).add(p.platform == PhonePlatform.ios ? 'iPhone' : 'Android phone');
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        RowsCard(
          children: [
            ListTile(
              leading: Icon(Icons.check_circle, color: context.stickers.live),
              title: const Text('Firebase is connected'),
              subtitle: Text(project),
              trailing: TextButton(onPressed: () => _connect(context, ref), child: const Text('Change key')),
            ),
            if (phones.isEmpty)
              const ListTile(leading: Icon(Icons.smartphone_outlined), title: Text('No phones yet'))
            else
              for (final MapEntry(key: name, value: kinds) in phones.entries)
                ListTile(
                  leading: const Icon(Icons.smartphone_outlined),
                  title: Text(name),
                  subtitle: Text(kinds.join(', ')),
                ),
          ],
        ),
        const SizedBox(height: 8),
        TextButton(onPressed: () => _remove(context, ref), child: const Text('Turn off for everyone')),
      ],
    );
  }
}

class _ConnectDialog extends ConsumerStatefulWidget {
  const _ConnectDialog();

  @override
  ConsumerState<_ConnectDialog> createState() => _ConnectDialogState();
}

class _ConnectDialogState extends ConsumerState<_ConnectDialog> {
  ({String name, String text})? _file;

  Future<void> _pick() => attempt(context, () async {
    final file = await ref.read(pickKeyFileProvider)();
    if (file != null && mounted) setState(() => _file = file);
  });

  @override
  Widget build(BuildContext context) => FormDialog<bool>(
    title: 'Connect Firebase',
    submitLabel: 'Connect',
    onSubmit: () async {
      await ref.read(apiProvider).push.setPushSettings(body: SetPushSettingsRequest(key: _file!.text));
      return true;
    },
    children: [
      const Text(
        '1. Create a project in the Firebase console.\n'
        '2. Open Project settings, Service accounts.\n'
        '3. Generate a new private key, and choose that file here.',
      ),
      FormField<String>(
        validator: (_) => _file == null ? 'Choose the key file' : null,
        builder: (field) => Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          spacing: 6,
          children: [
            OutlinedButton.icon(
              onPressed: _pick,
              icon: Icon(_file == null ? Icons.upload_file_outlined : Icons.check, size: 18),
              label: Text(_file?.name ?? 'Choose file', overflow: TextOverflow.ellipsis),
            ),
            if (field.errorText case final error?)
              Text(error, style: context.text.bodySmall?.copyWith(color: context.colors.error)),
          ],
        ),
      ),
      Align(
        alignment: Alignment.centerLeft,
        child: Wrap(
          children: [
            for (final (label, url) in [('Firebase console', _console), ('Full guide, with iPhone steps', _guide)])
              TextButton.icon(
                onPressed: () => launchUrl(url, mode: LaunchMode.externalApplication),
                icon: const Icon(Icons.open_in_new, size: 18),
                label: Text(label),
              ),
          ],
        ),
      ),
    ],
  );
}
