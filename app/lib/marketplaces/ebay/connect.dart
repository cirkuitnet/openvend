import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../core/api.dart';
import '../../core/data.dart';
import '../../core/errors.dart';
import '../../theme.dart';
import '../../widgets/dialogs.dart';
import '../../widgets/states.dart';

/// Get the sign-in link first, so the button can open it directly: browsers block windows
/// that open after a network call.
Future<void> showEbayConnect(BuildContext context, WidgetRef ref, {Account? account}) async {
  EbayConnect? start;
  await attempt(context, () async {
    start = await ref.read(apiProvider).ebay.connectEbay(body: ConnectEbayRequest(accountId: account?.id));
  });
  if (start == null || !context.mounted) return;
  final before = await ref.read(accountsProvider.future);
  if (!context.mounted) return;
  final connected = await showDialog<Account>(
    context: context,
    barrierDismissible: false,
    builder: (_) => _EbayConnectDialog(start: start!, before: before),
  );
  if (connected == null) return;
  ref
    ..invalidate(accountsProvider)
    ..invalidate(jobsProvider)
    ..invalidate(statsProvider);
  // Before anything can go up, eBay wants to know how the seller ships, gets paid and takes returns.
  final accounts = await ref.read(accountsProvider.future).catchError((_) => const <Account>[]);
  if (!context.mounted) return;
  final setup = accounts.any((a) => a.id == connected.id && a.posting.hold == PostingHold.setup);
  showMessage(
    context,
    setup
        ? '${connected.label} is connected. Now choose your business policies, so OpenVend can list items there.'
        : '${connected.label} is connected. Importing its listings.',
  );
  if (setup) context.go('/marketplaces/${connected.id}');
}

class _EbayConnectDialog extends ConsumerStatefulWidget {
  const _EbayConnectDialog({required this.start, required this.before});
  final EbayConnect start;
  final List<Account> before;

  @override
  ConsumerState<_EbayConnectDialog> createState() => _EbayConnectDialogState();
}

class _EbayConnectDialogState extends ConsumerState<_EbayConnectDialog> {
  final _response = TextEditingController();
  Timer? _poll;
  bool _opened = false;
  bool _busy = false;
  String? _error;

  @override
  void dispose() {
    _poll?.cancel();
    _response.dispose();
    super.dispose();
  }

  Future<void> _open() async {
    setState(() => _opened = true);
    // With HTTPS, eBay reports back to the server on its own: watch for the account.
    _poll ??= Timer.periodic(const Duration(seconds: 3), (_) => _check());
    await launchUrl(Uri.parse(widget.start.authorizeUrl));
  }

  Future<void> _check() async {
    try {
      final now = await ref.read(apiProvider).accounts.listAccounts();
      final wasConnected = {
        for (final a in widget.before)
          if (a.status == AccountStatus.connected) a.id,
      };
      final fresh = now
          .where((a) => a.marketplace == 'ebay' && a.status == AccountStatus.connected && !wasConnected.contains(a.id))
          .firstOrNull;
      if (fresh != null && mounted && !_busy) {
        _poll?.cancel();
        Navigator.pop(context, fresh);
      }
    } catch (_) {
      // Only a convenience: the paste field works either way.
    }
  }

  Future<void> _complete() async {
    if (_response.text.trim().isEmpty) {
      setState(() => _error = 'Paste the address of the page eBay showed you.');
      return;
    }
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final account = await ref
          .read(apiProvider)
          .ebay
          .completeEbayConnect(
            body: CompleteEbayConnectRequest(response: _response.text.trim(), state: widget.start.state),
          );
      if (mounted) Navigator.pop(context, account);
    } catch (e) {
      if (mounted) {
        setState(() {
          _error = errorText(e);
          _busy = false;
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final muted = context.text.bodyMedium?.copyWith(color: context.colors.onSurfaceVariant);
    return AlertDialog(
      title: const Text('Connect eBay'),
      scrollable: true,
      content: SizedBox(
        width: 420,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          mainAxisSize: MainAxisSize.min,
          children: [
            Text('Sign in with the eBay account that sells, and agree to let OpenVend in.', style: muted),
            const SizedBox(height: 16),
            Align(
              alignment: Alignment.centerLeft,
              child: _opened
                  ? OutlinedButton.icon(
                      onPressed: _open,
                      icon: const Icon(Icons.open_in_new, size: 18),
                      label: const Text('Open eBay again'),
                    )
                  : FilledButton.icon(
                      onPressed: _open,
                      icon: const Icon(Icons.open_in_new, size: 18),
                      label: const Text('Sign in on eBay'),
                    ),
            ),
            if (_opened) ...[
              const SizedBox(height: 24),
              Text(
                'If this window closes by itself, you are done. If eBay leaves you on a page that says thank you, '
                "copy that page's address and paste it here.",
                style: muted,
              ),
              const SizedBox(height: 16),
              TextField(
                controller: _response,
                minLines: 1,
                maxLines: 4,
                decoration: const InputDecoration(labelText: 'Address of the eBay page', hintText: 'https://…'),
              ),
            ],
            if (_error != null) ...[const SizedBox(height: 16), ErrorNote(_error!)],
          ],
        ),
      ),
      actions: [
        TextButton(onPressed: _busy ? null : () => Navigator.pop(context), child: const Text('Cancel')),
        if (_opened) FilledButton(onPressed: _busy ? null : _complete, child: Text(_busy ? 'Connecting…' : 'Finish')),
      ],
    );
  }
}
