import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';
import 'package:url_launcher/url_launcher.dart';

import '../core/api.dart';
import '../core/clipboard.dart';
import '../core/data.dart';
import '../theme.dart';
import '../widgets/dialogs.dart';
import '../widgets/info_tip.dart';
import '../widgets/page.dart';
import '../widgets/states.dart';

const _googleIssuer = 'https://accounts.google.com';
final _guide = Uri.parse('https://github.com/cirkuitnet/openvend/blob/main/docs/openid.md');

/// Under the list of users: whether they can sign in with Google or another provider.
class LoginSettingsSection extends ConsumerWidget {
  const LoginSettingsSection({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        const SectionTitle('Signing in'),
        AsyncView(
          value: ref.watch(loginSettingsProvider),
          onRetry: () => ref.invalidate(loginSettingsProvider),
          builder: (settings) => RowsCard(
            children: switch (settings.provider) {
              null => [
                ListTile(
                  title: const TipTitle(
                    'Sign in with Google',
                    'Or with your own Authentik, Keycloak or Authelia. Only for the users above.',
                  ),
                  trailing: OutlinedButton(onPressed: () => _edit(context, settings), child: const Text('Set up')),
                ),
              ],
              final provider => [
                ListTile(
                  title: Text('Sign in with ${provider.name}'),
                  subtitle: Text(provider.issuer),
                  trailing: Wrap(
                    children: [
                      TextButton(onPressed: () => _edit(context, settings), child: const Text('Edit')),
                      TextButton(onPressed: () => _remove(context, ref, provider), child: const Text('Remove')),
                    ],
                  ),
                ),
                SwitchListTile(
                  title: TipTitle(
                    'Passwords only at home',
                    'From the internet, people can only sign in with ${provider.name}. '
                        'On your home network, passwords keep working.',
                  ),
                  value: provider.passwordsHomeOnly,
                  onChanged: (on) => attempt(context, () async {
                    await ref
                        .read(apiProvider)
                        .auth
                        .setLoginProvider(
                          body: SetLoginProviderRequest(
                            name: provider.name,
                            issuer: provider.issuer,
                            clientId: provider.clientId,
                            passwordsHomeOnly: on,
                          ),
                        );
                    ref.invalidate(loginSettingsProvider);
                  }),
                ),
              ],
            },
          ),
        ),
      ],
    );
  }

  Future<void> _edit(BuildContext context, LoginProviderSettings settings) async {
    final saved = await showDialog<LoginProviderSettings>(context: context, builder: (_) => _ProviderDialog(settings));
    if (saved?.provider case final provider? when context.mounted) {
      showMessage(context, 'Saved. To try it, log out and choose "Sign in with ${provider.name}".');
    }
  }

  Future<void> _remove(BuildContext context, WidgetRef ref, LoginProviderSettingsProvider provider) async {
    final ok = await confirm(
      context,
      title: 'Remove ${provider.name}?',
      message: 'Everyone logs in with their password again. Devices that are logged in stay logged in.',
      action: 'Remove',
      destructive: true,
    );
    if (!ok || !context.mounted) return;
    await attempt(context, () async {
      await ref.read(apiProvider).auth.removeLoginProvider();
      ref.invalidate(loginSettingsProvider);
    });
  }
}

class _ProviderDialog extends ConsumerStatefulWidget {
  const _ProviderDialog(this.settings);
  final LoginProviderSettings settings;

  @override
  ConsumerState<_ProviderDialog> createState() => _ProviderDialogState();
}

class _ProviderDialogState extends ConsumerState<_ProviderDialog> {
  late final _current = widget.settings.provider;
  late bool _google = _current == null || _current.issuer == _googleIssuer;
  late final _name = TextEditingController(text: _google ? null : _current?.name);
  late final _issuer = TextEditingController(text: _google ? null : _current?.issuer);
  late final _clientId = TextEditingController(text: _current?.clientId);
  final _secret = TextEditingController();

  @override
  void dispose() {
    for (final c in [_name, _issuer, _clientId, _secret]) {
      c.dispose();
    }
    super.dispose();
  }

  Future<LoginProviderSettings> _save() async {
    final secret = _secret.text.trim();
    final issuer = _google ? _googleIssuer : _issuer.text.trim();
    final saved = await ref
        .read(apiProvider)
        .auth
        .setLoginProvider(
          body: SetLoginProviderRequest(
            name: _google ? 'Google' : _name.text.trim(),
            issuer: issuer,
            clientId: _clientId.text.trim(),
            clientSecret: secret.isEmpty ? null : secret,
            // A different provider has to prove itself first.
            passwordsHomeOnly: _current != null && _current.passwordsHomeOnly && _current.issuer == issuer,
          ),
        );
    ref.invalidate(loginSettingsProvider);
    return saved;
  }

  @override
  Widget build(BuildContext context) {
    final redirect = widget.settings.redirectUrl;
    return FormDialog<LoginProviderSettings>(
      title: 'Sign in with Google or OpenID',
      submitLabel: 'Save',
      onSubmit: _save,
      children: [
        RadioGroup<bool>(
          groupValue: _google,
          onChanged: (v) => setState(() => _google = v!),
          child: const Column(
            children: [
              RadioListTile(contentPadding: EdgeInsets.zero, value: true, title: Text('Google')),
              RadioListTile(
                contentPadding: EdgeInsets.zero,
                value: false,
                title: Text('Another OpenID provider'),
                subtitle: Text('Authentik, Keycloak, Authelia, ...'),
              ),
            ],
          ),
        ),
        if (_google && !redirect.startsWith('https://'))
          const ErrorNote(
            'Google needs an https:// address, and this server has none yet. Set one up first (PUBLIC_URL), '
            'then come back.',
          ),
        Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text('Redirect URL, to enter at ${_google ? 'Google' : 'the provider'}', style: context.text.labelLarge),
            Row(
              children: [
                Expanded(child: SelectableText(redirect, style: context.text.bodySmall)),
                IconButton(
                  tooltip: 'Copy',
                  icon: const Icon(Icons.copy, size: 18),
                  onPressed: () => attempt(context, () => copyText(redirect)),
                ),
              ],
            ),
          ],
        ),
        if (!_google) ...[
          Field(_name, 'Name', required: true, hint: 'Authentik', help: 'For the button: "Sign in with ..."'),
          Field(
            _issuer,
            'Issuer address',
            required: true,
            hint: 'https://auth.example.com/application/o/openvend/',
            keyboard: TextInputType.url,
          ),
        ],
        Field(_clientId, 'Client ID', required: true),
        Field(
          _secret,
          'Client secret',
          required: _current == null,
          labelAbove: _current != null,
          hint: _current == null ? null : 'Leave empty to keep the saved one',
        ),
        Align(
          alignment: Alignment.centerLeft,
          child: TextButton.icon(
            onPressed: () => launchUrl(_guide, mode: LaunchMode.externalApplication),
            icon: const Icon(Icons.open_in_new, size: 18),
            label: const Text('Where to get these'),
          ),
        ),
      ],
    );
  }
}
