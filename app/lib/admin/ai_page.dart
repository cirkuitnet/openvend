import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';
import 'package:url_launcher/url_launcher.dart';

import '../core/api.dart';
import '../core/data.dart';
import '../core/format.dart';
import '../theme.dart';
import '../widgets/buttons.dart';
import '../widgets/dialogs.dart';
import '../widgets/info_tip.dart';
import '../widgets/page.dart';
import '../widgets/states.dart';

final _guide = Uri.parse('https://github.com/cirkuitnet/openvend/blob/main/docs/ai.md');

String _providerName(AiProvider p) => switch (p) {
  AiProvider.openai => 'OpenAI',
  AiProvider.claude => 'Claude',
  _ => 'Your own server',
};

/// Who gets the data. Always in plain sight, with the details behind the "i".
class _Sent extends StatelessWidget {
  const _Sent(this.provider, [this.address]);
  final AiProvider provider;
  final String? address;

  @override
  Widget build(BuildContext context) {
    final who = switch (provider) {
      AiProvider.openai => 'OpenAI',
      AiProvider.claude => 'Anthropic, the company behind Claude',
      _ => address ?? 'your server',
    };
    return TipTitle(
      'Item photos and what you type about them go to $who.',
      'For a listing: up to four photos, what you typed in the title, description and details, and your tag names. '
          'Photos are made smaller first, and lose hidden data such as where they were taken. For the details marketplaces ask: the same, and what the '
          'item was copied with. For the text of each marketplace: the same details, without photos. For a search: the '
          'sentence, and the names of your marketplaces and tags. Never prices, costs, notes, sales or buyers.',
      style: context.text.bodyMedium,
    );
  }
}

/// Optional helpers. The AI ones are off until an admin connects a model; numbering needs none.
class AiPage extends ConsumerWidget {
  const AiPage({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) => AppPage(
    title: 'AI features',
    maxWidth: 680,
    intro:
        'Write listings from photos and search in your own words, with OpenAI, Claude or a model on your own server.',
    children: [
      AsyncView(
        value: ref.watch(aiSettingsProvider),
        onRetry: () => ref.invalidate(aiSettingsProvider),
        builder: (settings) => settings == null ? const _Off() : _On(settings),
      ),
      const SectionTitle('Item numbers (SKUs)'),
      AsyncView(
        value: ref.watch(skuSettingsProvider),
        onRetry: () => ref.invalidate(skuSettingsProvider),
        builder: _Skus.new,
      ),
    ],
  );
}

Future<void> _connect(BuildContext context, WidgetRef ref, AiSettings? current) async {
  final saved = await showDialog<AiSettings>(
    context: context,
    barrierDismissible: false,
    builder: (_) => _ConnectDialog(current),
  );
  if (saved == null || !context.mounted) return;
  _refresh(ref);
  await _check(context, ref);
}

void _refresh(WidgetRef ref) => ref
  ..invalidate(aiSettingsProvider)
  ..invalidate(aiFeaturesProvider);

Future<void> _check(BuildContext context, WidgetRef ref) async {
  showMessage(context, 'Trying it with a test picture. A model at home may take a minute to start.');
  await attempt(context, () async {
    final result = await ref.read(apiProvider).ai.checkAi();
    if (!context.mounted) return;
    _refresh(ref);
    showMessage(
      context,
      result.readsPhotos
          ? 'It works, and it can read photos.'
          : 'It works, but this model can’t read photos. Pick another one to write listings from photos.',
    );
  });
}

class _Off extends ConsumerWidget {
  const _Off();

  @override
  Widget build(BuildContext context, WidgetRef ref) => RowsCard(
    children: [
      ListTile(
        leading: const Icon(Icons.auto_awesome_outlined),
        title: const Text('No model connected'),
        subtitle: const Text('Nothing is sent to anyone.'),
        trailing: FilledButton(onPressed: () => _connect(context, ref, null), child: const Text('Connect')),
      ),
    ],
  );
}

class _On extends ConsumerWidget {
  const _On(this.settings);
  final AiSettings settings;

  Future<void> _set(
    BuildContext context,
    WidgetRef ref, {
    bool? autoDraft,
    bool? smartSearch,
    bool? autoFill,
    bool? agreeToFill,
  }) => attempt(context, () async {
    await ref
        .read(apiProvider)
        .ai
        .setAiSettings(
          body: SetAiSettingsRequest(
            provider: settings.provider,
            baseUrl: settings.baseUrl,
            model: settings.model,
            autoDraft: autoDraft ?? settings.autoDraft,
            smartSearch: smartSearch ?? settings.smartSearch,
            autoFill: autoFill ?? settings.autoFill,
            agreeToFill: agreeToFill,
          ),
        );
    _refresh(ref);
  });

  Future<void> _remove(BuildContext context, WidgetRef ref) async {
    final ok = await confirm(
      context,
      title: 'Turn off AI features?',
      message: 'OpenVend forgets the connection and its key. Your items stay as they are.',
      action: 'Turn off',
      destructive: true,
    );
    if (!ok || !context.mounted) return;
    await attempt(context, () async {
      await ref.read(apiProvider).ai.removeAi();
      _refresh(ref);
    });
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final seesPhotos = settings.readsPhotos != false;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        RowsCard(
          children: [
            ListTile(
              title: Text(_providerName(settings.provider)),
              subtitle: Text([settings.model, ?settings.baseUrl].join('\n')),
              trailing: Wrap(
                children: [
                  TextButton(onPressed: () => _check(context, ref), child: const Text('Test')),
                  TextButton(onPressed: () => _connect(context, ref, settings), child: const Text('Edit')),
                ],
              ),
            ),
            SwitchListTile(
              title: const TipTitle(
                'Write listings from photos by itself',
                'When you add photos to a new item, it suggests a title, description, brand, tags and more. You check '
                    'them before saving. When this is off, there is a button for it.',
              ),
              subtitle: seesPhotos ? null : const Text('This model can’t read photos. Pick another one to use this.'),
              value: settings.autoDraft && seesPhotos,
              onChanged: seesPhotos ? (on) => _set(context, ref, autoDraft: on) : null,
            ),
            SwitchListTile(
              title: const TipTitle(
                'Search in your own words',
                '"Winter coats that have been up for two months" sets the filters for you.',
              ),
              value: settings.smartSearch,
              onChanged: (on) => _set(context, ref, smartSearch: on),
            ),
            SwitchListTile(
              title: const TipTitle(
                'Fill in what marketplaces ask',
                'Finds the category, brand, size and more for your items by itself, also before you list them. What it '
                    'finds waits under To fix until you confirm it. It never fills in the condition.',
              ),
              value: settings.autoFill,
              onChanged: (on) => _set(context, ref, autoFill: on),
            ),
            if (settings.fillAsksFor case final items?)
              ListTile(
                title: Text('Fill in ${plural(items, 'item')} now?'),
                subtitle: Text('${_providerName(settings.provider)} charges you for it.'),
                trailing: AsyncButton(
                  label: 'Start',
                  kind: ButtonKind.outlined,
                  onPressed: () => _set(context, ref, agreeToFill: true),
                ),
              ),
          ],
        ),
        const SizedBox(height: 14),
        _Sent(settings.provider, settings.baseUrl),
        const SizedBox(height: 8),
        Align(
          alignment: Alignment.centerLeft,
          child: TextButton(onPressed: () => _remove(context, ref), child: const Text('Turn off AI features')),
        ),
      ],
    );
  }
}

class _Header {
  _Header(String name, {bool saved = false}) : name = TextEditingController(text: name), saved = saved ? name : null;
  final TextEditingController name;
  final value = TextEditingController();

  /// The name it was saved under. The server never shows its value.
  final String? saved;

  void dispose() {
    name.dispose();
    value.dispose();
  }
}

/// Two steps: prove that the connection works, then pick one of the models found there.
class _ConnectDialog extends ConsumerStatefulWidget {
  const _ConnectDialog(this.current);
  final AiSettings? current;

  @override
  ConsumerState<_ConnectDialog> createState() => _ConnectDialogState();
}

class _ConnectDialogState extends ConsumerState<_ConnectDialog> {
  late AiProvider _provider = widget.current?.provider ?? AiProvider.openai;
  late final _address = TextEditingController(text: widget.current?.baseUrl);
  final _key = TextEditingController();
  late final _headers = [for (final name in widget.current?.headers ?? const <String>[]) _Header(name, saved: true)];
  AiModels? _found;
  String? _model;

  @override
  void dispose() {
    _address.dispose();
    _key.dispose();
    for (final h in _headers) {
      h.dispose();
    }
    super.dispose();
  }

  bool get _own => _provider == AiProvider.custom;
  String? get _newKey => _key.text.trim().isEmpty ? null : _key.text.trim();

  /// The saved key and headers go with one provider and address.
  bool get _same {
    final c = widget.current;
    return c != null && c.provider == _provider && (!_own || c.baseUrl == _address.text.trim());
  }

  bool get _hasKey => _same && widget.current!.hasKey;

  List<AiHeader>? get _sentHeaders => _own
      ? [
          for (final h in _headers)
            AiHeader(name: h.name.text.trim(), value: h.value.text.trim().isEmpty ? null : h.value.text.trim()),
        ]
      : null;

  Future<AiSettings?> _submit() async {
    final ai = ref.read(apiProvider).ai;
    final found = _found;
    if (found == null) {
      final models = await ai.findAiModels(
        body: FindAiModelsRequest(
          provider: _provider,
          baseUrl: _own ? _address.text.trim() : null,
          apiKey: _newKey,
          headers: _sentHeaders,
        ),
      );
      if (!mounted) return null;
      final ids = [for (final m in models.models) m.id];
      setState(() {
        _found = models;
        _model = ids.contains(widget.current?.model) ? widget.current!.model : ids.firstOrNull;
      });
      return null;
    }
    return ai.setAiSettings(
      body: SetAiSettingsRequest(
        provider: _provider,
        baseUrl: found.baseUrl,
        apiKey: _newKey,
        headers: _sentHeaders,
        model: _model!,
        autoDraft: widget.current?.autoDraft ?? true,
        smartSearch: widget.current?.smartSearch ?? true,
      ),
    );
  }

  @override
  Widget build(BuildContext context) => FormDialog<AiSettings?>(
    title: _found == null ? 'Connect a model' : 'Pick a model',
    submitLabel: _found == null ? 'Next' : 'Save',
    onSubmit: _submit,
    stayOpenOn: (result) => result == null,
    children: _found == null ? _connection(context) : _models(context, _found!),
  );

  List<Widget> _connection(BuildContext context) => [
    RadioGroup<AiProvider>(
      groupValue: _provider,
      onChanged: (v) => setState(() => _provider = v!),
      child: const Column(
        children: [
          RadioListTile<AiProvider>(contentPadding: EdgeInsets.zero, value: AiProvider.openai, title: Text('OpenAI')),
          RadioListTile<AiProvider>(contentPadding: EdgeInsets.zero, value: AiProvider.claude, title: Text('Claude')),
          RadioListTile<AiProvider>(
            contentPadding: EdgeInsets.zero,
            value: AiProvider.custom,
            title: TipTitle(
              'Your own server',
              'Ollama, LM Studio, llama.cpp, vLLM, or anything else with an OpenAI-compatible API',
            ),
          ),
        ],
      ),
    ),
    if (_own)
      Field(
        _address,
        'Address',
        required: true,
        hint: 'http://192.168.1.60:11434',
        keyboard: TextInputType.url,
        help: 'As the OpenVend server reaches it, so not localhost',
        validator: (v) {
          final uri = Uri.tryParse(v);
          return uri != null && uri.host.isNotEmpty && (uri.isScheme('http') || uri.isScheme('https'))
              ? null
              : 'Start with http:// or https://';
        },
      ),
    ListenableBuilder(
      listenable: _address,
      builder: (_, _) => Field(
        _key,
        _own ? 'API key, if it needs one' : 'API key',
        required: !_own && !_hasKey,
        help: _own
            ? (_hasKey ? 'Leave empty to keep the saved one' : null)
            : '${_hasKey ? 'Leave empty to keep the saved one. ' : ''}You make a key in your '
                  '${_providerName(_provider)} developer account. What you use is billed there, apart from a chat '
                  'subscription.',
      ),
    ),
    if (_own) ...[
      for (final h in _headers) _headerRow(h),
      Row(
        children: [
          TextButton.icon(
            onPressed: () => setState(() => _headers.add(_Header(''))),
            icon: const Icon(Icons.add, size: 18),
            label: const Text('Add a header'),
          ),
          const InfoTip(
            'Only if something in front of the server asks for it, such as a proxy or Cloudflare Access. It is sent '
            'along with every request.',
          ),
        ],
      ),
    ],
    _Sent(_provider),
    Align(
      alignment: Alignment.centerLeft,
      child: TextButton.icon(
        onPressed: () => launchUrl(_guide, mode: LaunchMode.externalApplication),
        icon: const Icon(Icons.open_in_new, size: 18),
        label: const Text('How to set this up'),
      ),
    ),
  ];

  Widget _headerRow(_Header h) => Row(
    key: ObjectKey(h),
    crossAxisAlignment: CrossAxisAlignment.start,
    children: [
      Expanded(
        child: Field(
          h.name,
          'Header',
          required: true,
          validator: (v) => v.contains(RegExp(r'[\s:]')) ? 'No spaces or colons' : null,
        ),
      ),
      const SizedBox(width: 8),
      Expanded(
        child: ListenableBuilder(
          listenable: Listenable.merge([_address, h.name]),
          builder: (_, _) {
            final kept = h.saved == h.name.text.trim() && _same;
            return Field(h.value, 'Value', required: !kept, help: kept ? 'Leave empty to keep the saved one' : null);
          },
        ),
      ),
      IconButton(
        tooltip: 'Remove this header',
        icon: const Icon(Icons.close),
        onPressed: () {
          setState(() => _headers.remove(h));
          // Its fields are still on screen until the next frame.
          WidgetsBinding.instance.addPostFrameCallback((_) => h.dispose());
        },
      ),
    ],
  );

  List<Widget> _models(BuildContext context, AiModels found) => [
    DropdownButtonFormField<String>(
      initialValue: _model,
      isExpanded: true,
      decoration: InputDecoration(
        labelText: 'Model',
        suffixIcon: _own ? const InfoTip('To write listings from photos, it has to be one that reads images') : null,
      ),
      items: [
        for (final m in found.models)
          DropdownMenuItem(
            value: m.id,
            child: Text(m.name, overflow: TextOverflow.ellipsis),
          ),
      ],
      validator: (v) => v == null ? 'Pick a model' : null,
      onChanged: (v) => _model = v,
    ),
    Align(
      alignment: Alignment.centerLeft,
      child: TextButton.icon(
        onPressed: () => setState(() => _found = null),
        icon: const Icon(Icons.arrow_back, size: 18),
        label: const Text('Change the connection'),
      ),
    ),
  ];
}

class _Skus extends ConsumerWidget {
  const _Skus(this.settings);
  final SkuSettings settings;

  Future<void> _save(WidgetRef ref, {String? prefix, bool? automatic}) async {
    await ref
        .read(apiProvider)
        .items
        .setSkuSettings(
          body: SetSkuSettingsRequest(prefix: prefix ?? settings.prefix, automatic: automatic ?? settings.automatic),
        );
    ref.invalidate(skuSettingsProvider);
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) => RowsCard(
    children: [
      SwitchListTile(
        title: const TipTitle(
          'Number new items by themselves',
          'Items you add without a SKU get the next number. Imported items are left alone. Works without AI.',
        ),
        value: settings.automatic,
        onChanged: (on) => attempt(context, () => _save(ref, automatic: on)),
      ),
      ListTile(
        title: Text('Next number: ${settings.next}'),
        trailing: TextButton(
          onPressed: () => showDialog<bool>(
            context: context,
            builder: (_) => _PrefixDialog(settings.prefix, (prefix) => _save(ref, prefix: prefix)),
          ),
          child: const Text('Change prefix'),
        ),
      ),
    ],
  );
}

class _PrefixDialog extends StatefulWidget {
  const _PrefixDialog(this.prefix, this.save);
  final String prefix;
  final Future<void> Function(String prefix) save;

  @override
  State<_PrefixDialog> createState() => _PrefixDialogState();
}

class _PrefixDialogState extends State<_PrefixDialog> {
  late final _prefix = TextEditingController(text: widget.prefix);

  @override
  void dispose() {
    _prefix.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => FormDialog<bool>(
    title: 'SKU prefix',
    submitLabel: 'Save',
    onSubmit: () async {
      await widget.save(_prefix.text.trim());
      return true;
    },
    children: [
      Field(
        _prefix,
        'Prefix',
        autofocus: true,
        help: 'Comes before the number, like OV-0001. Counting goes on from the highest number with this prefix.',
        validator: (v) => v.length > 20 ? 'Use at most 20 characters' : null,
      ),
    ],
  );
}
