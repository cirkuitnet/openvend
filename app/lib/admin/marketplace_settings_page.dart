import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:intl/intl.dart';
import 'package:material_ui/material_ui.dart';
import 'package:url_launcher/url_launcher.dart';

import '../core/api.dart';
import '../core/data.dart';
import '../core/errors.dart';
import '../core/format.dart';
import '../widgets/dialogs.dart';
import '../widgets/info_tip.dart';
import '../widgets/page.dart';
import '../widgets/states.dart';

class MarketplaceSettingsLoader extends ConsumerWidget {
  const MarketplaceSettingsLoader({super.key, required this.id});
  final String id;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final accounts = ref.watch(accountsProvider);
    final marketplaces = ref.watch(marketplacesProvider).value;
    final account = accounts.value?.where((a) => a.id == id).firstOrNull;
    if (account != null && marketplaces != null) {
      return MarketplaceSettingsPage(
        key: ValueKey(id),
        account: account,
        marketplace: marketplaces.where((m) => m.id == account.marketplace).firstOrNull,
      );
    }
    return Scaffold(
      appBar: AppBar(),
      body: AsyncView(
        value: accounts,
        onRetry: () => ref.invalidate(accountsProvider),
        builder: (_) => marketplaces == null
            ? const SizedBox.shrink()
            : const Center(child: Text("This account isn't connected any more.")),
      ),
    );
  }
}

String _clock(int hour) => DateFormat.j().format(DateTime(2000, 1, 1, hour));

/// What OpenVend lists on an account by itself.
enum _Listing { automatic, picked, off }

/// How OpenVend uses one account: prices, new listings, and how often it looks.
class MarketplaceSettingsPage extends ConsumerStatefulWidget {
  const MarketplaceSettingsPage({super.key, required this.account, required this.marketplace});
  final Account account;
  final Marketplace? marketplace;

  @override
  ConsumerState<MarketplaceSettingsPage> createState() => _MarketplaceSettingsPageState();
}

class _MarketplaceSettingsPageState extends ConsumerState<MarketplaceSettingsPage> {
  final _form = GlobalKey<FormState>();
  late final Posting _posting = widget.account.posting;
  late final _label = TextEditingController(text: widget.account.label);
  late final _markup = TextEditingController(text: percent(_posting.markupPercent));
  late final _perDay = TextEditingController(text: '${_posting.postsPerDay}');
  late bool _fromOthers = _posting.listFromOthers;
  late int _from = _posting.postHoursFrom;
  late int _to = _posting.postHoursTo;

  late _Listing _listing = !_posting.listItems
      ? _Listing.off
      : _posting.autoList
      ? _Listing.automatic
      : _Listing.picked;
  late final _ebay = widget.account.settings['ebay'] as Map?;

  /// Someone started on the policies. Until then the page saves without them, as listing starts switched on.
  late bool _settingUp = _ebay != null;
  late String? _shipping = _ebay?['shippingPolicyId'] as String?;
  late String? _payment = _ebay?['paymentPolicyId'] as String?;
  late String? _returns = _ebay?['returnPolicyId'] as String?;
  late final _postalCode = TextEditingController(text: _ebay?['postalCode'] as String?);

  int get _salesBefore => _setting('salesPollMinutes') ?? widget.marketplace?.salesPollMinutes.toInt() ?? 10;
  late int _sales = _salesBefore;
  late int _import = _setting('importPollMinutes') ?? widget.marketplace?.importPollMinutes.toInt() ?? 360;
  late int _importPerDay = _setting('listingsPerDay') ?? 0;
  bool get _wasQuiet =>
      !widget.account.settings.containsKey('quietHours') || widget.account.settings['quietHours'] != null;
  late bool _quiet = _wasQuiet;
  late final _takeDown = widget.account.takeDown;

  /// Listings to mark sold a day, at most. 0: off.
  late int _markSold = _takeDown?.enabled ?? false ? _takeDown!.perDay : 0;

  late int? _detailsPerDay = widget.account.detailsPerDay;

  bool _edited = false;
  bool _busy = false;
  String? _error;

  int? _setting(String key) => (widget.account.settings[key] as num?)?.toInt();

  String get _name => marketplaceName(widget.account.marketplace);

  bool get _canList => _posting.canList;
  bool get _listItems => _listing != _Listing.off;
  bool get _auto => _listing == _Listing.automatic;

  /// Checking a website too often looks like a bot; only offer API marketplaces short gaps.
  bool get _api => widget.marketplace?.executor != Executor.worker;

  @override
  void dispose() {
    for (final c in [_label, _markup, _perDay, _postalCode]) {
      c.dispose();
    }
    super.dispose();
  }

  void _edit(VoidCallback change) => setState(() {
    change();
    _edited = true;
  });

  Future<void> _confirmLeave() async {
    if (_busy) return;
    final leave = await confirm(
      context,
      title: 'Leave without saving?',
      message: 'What you changed here will be lost.',
      action: 'Leave',
      destructive: true,
    );
    if (leave && mounted) Navigator.pop(context);
  }

  static num? _parsePercent(String text) {
    final n = num.tryParse(text.trim().replaceAll('%', '').replaceAll(',', '.'));
    return n == null || n < -90 || n > 500 ? null : n;
  }

  static int? _parsePerDay(String text) {
    final n = int.tryParse(text.trim());
    return n == null || n < 1 || n > 250 ? null : n;
  }

  /// Items for sale on another marketplace can be a whole inventory, so they only go up here once someone agrees.
  Future<bool?> _askAboutOthers() {
    final count = _posting.fromOthers;
    final perDay = _parsePerDay(_perDay.text) ?? _posting.postsPerDay;
    final days = (count / perDay).ceil();
    return choose(
      context,
      title: 'List ${plural(count, 'item')} from other marketplaces?',
      message:
          'They become real listings on $_name, up to $perDay a day${days > 1 ? ' for about $days days' : ''}. '
          'Items you import later are listed too.',
      action: 'List them',
      other: 'Only new items',
    );
  }

  Future<void> _save() async {
    if (_busy) return;
    if (!_form.currentState!.validate()) {
      setState(() => _error = 'Fix the fields marked in red, then save again.');
      return;
    }
    final switchedOn = _listItems && _auto && !(_posting.listItems && _posting.autoList);
    if (_canList && switchedOn && !_fromOthers && _posting.fromOthers > 0) {
      final too = await _askAboutOthers();
      if (too == null || !mounted) return;
      _fromOthers = too;
    }
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await ref
          .read(apiProvider)
          .accounts
          .updateAccount(
            id: widget.account.id,
            body: UpdateAccountRequest(
              label: _label.text.trim(),
              settings: UpdateAccountRequestSettings(
                listItems: _canList ? _listItems : null,
                // While listing is off, what it did before stays.
                autoList: _canList && _listItems ? _auto : null,
                listFromOthers: _canList ? _auto && _fromOthers : null,
                ebay: switch ((_shipping, _payment, _returns, _postalCode.text.trim())) {
                  (final shipping?, final payment?, final returns?, final postalCode) when postalCode.isNotEmpty =>
                    UpdateAccountRequestSettingsEbay(
                      shippingPolicyId: shipping,
                      paymentPolicyId: payment,
                      returnPolicyId: returns,
                      postalCode: postalCode,
                    ),
                  _ => null,
                },
                markupPercent: _parsePercent(_markup.text) ?? 0,
                postsPerDay: _parsePerDay(_perDay.text),
                postHours: UpdateAccountRequestSettingsPostHours(from: _from, to: _to),
                // Only when changed, so an account nobody set up keeps following the defaults.
                salesPollMinutes: _sales == _salesBefore ? null : _sales,
                importPollMinutes: _import,
                listingsPerDay: _api ? null : _importPerDay,
                detailsPerDay: _detailsPerDay,
                takeDown: _takeDown == null || (_markSold > 0) == _takeDown.enabled ? null : _markSold > 0,
                delistsPerDay: _markSold > 0 ? _markSold : null,
                // Only when switched: someone may have set other hours through the API.
                quietHours: _api || _quiet == _wasQuiet
                    ? null
                    : (value: _quiet ? const UpdateAccountRequestSettingsQuietHours(from: 23, to: 7) : null),
              ),
            ),
          );
      if (!mounted) return;
      ref.invalidate(accountsProvider);
      refreshInventory(ref.invalidate);
      showMessage(context, 'Settings saved.');
      context.go('/marketplaces');
    } catch (e) {
      if (mounted) setState(() => _error = errorText(e));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  static String _every(int minutes) => minutes == 0
      ? 'Only when I ask'
      : minutes % 1440 == 0
      ? 'Every ${minutes == 1440 ? 'day' : '${minutes ~/ 1440} days'}'
      : minutes % 60 == 0
      ? 'Every ${minutes == 60 ? 'hour' : '${minutes ~/ 60} hours'}'
      : 'Every $minutes minutes';

  Widget _choice<T>(
    String label,
    T value,
    List<T> options,
    String Function(T) describe,
    void Function(T) onChanged, {
    String? help,
  }) => DropdownButtonFormField<T>(
    initialValue: value,
    isExpanded: true,
    decoration: InputDecoration(
      labelText: label, // It takes the place of the arrow.
      suffixIcon: help == null
          ? null
          : Row(mainAxisSize: MainAxisSize.min, children: [InfoTip(help), const Icon(Icons.arrow_drop_down)]),
    ),
    items: [for (final o in options) DropdownMenuItem(value: o, child: Text(describe(o)))],
    onChanged: (v) => _edit(() => onChanged(v as T)),
  );

  Widget _number(
    String label,
    int value,
    List<int> options,
    String Function(int) describe,
    void Function(int) set, {
    String? help,
  }) => _choice(label, value, {...options, value}.toList()..sort(), describe, set, help: help);

  static String _firstImport(int n) => n == 0 ? 'All at once' : _upTo(n);

  static String _upTo(int n) => n == 0 ? 'Off' : 'Up to $n a day';

  Widget _hour(String label, int value, void Function(int) set) =>
      _choice(label, value, [for (var h = 0; h < 24; h++) h], _clock, set);

  Widget _toggle(String title, String tip, bool value, void Function(bool) set) => SwitchListTile(
    contentPadding: EdgeInsets.zero,
    title: TipTitle(title, tip),
    value: value,
    onChanged: (v) => _edit(() => set(v)),
  );

  /// eBay wants every listing to name the seller's own policies.
  Widget _policies() {
    final policies = ref.watch(ebayPoliciesProvider(widget.account.id));
    return switch (policies) {
      AsyncValue(:final error?) when !policies.isLoading => Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        spacing: 12,
        children: [
          ErrorNote(errorText(error)),
          OutlinedButton(
            onPressed: () => ref.invalidate(ebayPoliciesProvider(widget.account.id)),
            child: const Text('Try again'),
          ),
        ],
      ),
      AsyncValue(value: final p?) when !policies.isLoading => () {
        final empty = [
          if (p.shipping.isEmpty) 'shipping',
          if (p.payment.isEmpty) 'payment',
          if (p.returns.isEmpty) 'returns',
        ];
        if (empty.isNotEmpty) {
          return Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            spacing: 12,
            children: [
              Text('eBay needs these policies first: ${empty.join(', ')}.'),
              Wrap(
                spacing: 8,
                runSpacing: 8,
                children: [
                  OutlinedButton.icon(
                    onPressed: () => launchUrl(Uri.parse(p.manageUrl)),
                    icon: const Icon(Icons.open_in_new, size: 18),
                    label: const Text('Add on eBay'),
                  ),
                  TextButton(
                    onPressed: () => ref.invalidate(ebayPoliciesProvider(widget.account.id)),
                    child: const Text('Check again'),
                  ),
                ],
              ),
            ],
          );
        }
        return Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          spacing: 16,
          children: [
            _policy('Shipping policy', p.shipping, _shipping, (v) => _shipping = v),
            _policy('Payment policy', p.payment, _payment, (v) => _payment = v),
            _policy('Return policy', p.returns, _returns, (v) => _returns = v),
            Field(
              _postalCode,
              'ZIP code',
              required: _settingUp,
              help: 'Where your items ship from. Buyers only see the town.',
              validator: (v) => v.length < 2 || v.length > 12 ? 'Enter a ZIP code' : null,
            ),
          ],
        );
      }(),
      _ => const LoadingState(),
    };
  }

  Widget _policy(String label, List<EbayPolicy> policies, String? value, void Function(String?) set) {
    final known = policies.any((p) => p.id == value) ? value : null;
    // With only one, there is nothing to choose.
    final chosen = known ?? (policies.length == 1 ? policies.single.id : null);
    if (chosen != value) set(chosen);
    return DropdownButtonFormField<String>(
      initialValue: chosen,
      isExpanded: true,
      decoration: InputDecoration(labelText: label),
      items: [for (final p in policies) DropdownMenuItem(value: p.id, child: Text(p.name))],
      validator: (v) => v == null && (_settingUp || _postalCode.text.trim().isNotEmpty) ? 'Choose one' : null,
      onChanged: (v) => _edit(() {
        _settingUp = true;
        set(v);
      }),
    );
  }

  /// Items that are for sale elsewhere, with a way to add them later.
  Widget _others() {
    final items = '${plural(_posting.fromOthers, 'item')} from other marketplaces';
    if (_fromOthers) return Text('$items will be listed too');
    return Row(
      spacing: 12,
      children: [
        Expanded(child: Text(items)),
        OutlinedButton(
          onPressed: () async {
            if (await _askAboutOthers() == true && mounted) _edit(() => _fromOthers = true);
          },
          child: const Text('List them'),
        ),
      ],
    );
  }

  String get _example {
    final n = _parsePercent(_markup.text);
    return n == null || n == 0
        ? 'Raises your price on $_name'
        : 'A ${money(2000, defaultCurrency)} item costs ${money(priceThere(widget.account.marketplace, markedUp(2000, n)), defaultCurrency)} here';
  }

  String get _pace {
    final perDay = _parsePerDay(_perDay.text);
    if (perDay == null) return '';
    final hours = _from == _to ? 24 : (_to - _from) % 24;
    final minutes = hours * 60 ~/ perDay;
    final gap = minutes < 60
        ? '$minutes min'
        : minutes % 60 == 0
        ? '${minutes ~/ 60} h'
        : '${minutes ~/ 60} h ${minutes % 60} min';
    final waiting = _posting.waiting;
    return [
      if (perDay > 1) 'About one every $gap',
      if (waiting > 0) '${plural(waiting, 'item')} waiting: ${plural((waiting / perDay).ceil(), 'day')}',
    ].join('. ');
  }

  @override
  Widget build(BuildContext context) {
    Widget section(String title, List<Widget> children) => Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        SectionTitle(title),
        Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 16, children: children),
      ],
    );

    return AppPage(
      title: '$_name settings',
      maxWidth: 560,
      children: [
        Form(
          key: _form,
          canPop: !_edited,
          onPopInvokedWithResult: (popped, _) => popped ? null : _confirmLeave(),
          onChanged: _edited ? null : () => setState(() => _edited = true),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Field(_label, 'Name', required: true),
              const SizedBox(height: 16),
              ListenableBuilder(
                listenable: _markup,
                builder: (_, _) => Field(
                  _markup,
                  'Markup %',
                  help: _example,
                  keyboard: const TextInputType.numberWithOptions(decimal: true, signed: true),
                  validator: (v) => _parsePercent(v) == null ? 'Enter a number from -90 to 500' : null,
                ),
              ),
              if (_canList)
                section('Listing', [
                  _choice(
                    'List items on $_name',
                    _listing,
                    _Listing.values,
                    (v) => switch (v) {
                      _Listing.automatic => 'Automatically',
                      _Listing.picked => 'Only items I pick',
                      _Listing.off => 'Off',
                    },
                    (v) {
                      if (v != _Listing.off && !_listItems) _settingUp = true;
                      // Chosen again, it asks again.
                      if (v != _Listing.automatic) _fromOthers = false;
                      _listing = v;
                    },
                    help:
                        'Automatically: new and imported items'
                        '${_api ? '' : '. $_name may restrict accounts that use automation.'}',
                  ),
                  if (_auto && _posting.fromOthers > 0) _others(),
                  if (_listItems) ...[
                    if (widget.account.marketplace == 'ebay') _policies(),
                    ListenableBuilder(
                      listenable: _perDay,
                      builder: (_, _) => Field(
                        _perDay,
                        'Maximum listings a day',
                        required: true,
                        help: _pace,
                        keyboard: TextInputType.number,
                        validator: (v) => _parsePerDay(v) == null ? 'Enter a whole number from 1 to 250' : null,
                      ),
                    ),
                    Row(
                      spacing: 16,
                      children: [
                        Expanded(child: _hour('From', _from, (v) => _from = v)),
                        Expanded(child: _hour('Until', _to, (v) => _to = v)),
                      ],
                    ),
                  ],
                ]),
              section('Sync', [
                _number(
                  'Check for sales',
                  _sales,
                  _api ? [5, 10, 30, 60] : [60, 120, 240, 480, 1440],
                  _every,
                  (v) => _sales = v,
                ),
                if (_takeDown != null)
                  _number(
                    'Mark sold when sold elsewhere',
                    _markSold,
                    [0, 5, 10, 20, 40],
                    _upTo,
                    (v) => _markSold = v,
                    help: 'Off: you get an alert instead. $_name may restrict accounts that use automation.',
                  ),
                _number('Import listings', _import, [0, 360, 720, 1440, 10080], _every, (v) => _import = v),
                if (!_api) ...[
                  if (widget.account.importProgress?.importing ?? false)
                    _number('First import', _importPerDay, [0, 250, 500, 1000], _firstImport, (v) => _importPerDay = v),
                  if (_detailsPerDay case final perDay?)
                    _number(
                      'Copy descriptions and photos',
                      perDay,
                      [0, 50, 100, 200, 300],
                      _upTo,
                      (v) => _detailsPerDay = v,
                    ),
                  _toggle('Pause overnight', _quietHours, _quiet, (v) => _quiet = v),
                ],
              ]),
              const SizedBox(height: 24),
              if (_error != null) Padding(padding: const EdgeInsets.only(bottom: 16), child: ErrorNote(_error!)),
              Align(
                alignment: Alignment.centerLeft,
                child: FilledButton(onPressed: _busy ? null : _save, child: Text(_busy ? 'Saving…' : 'Save')),
              ),
            ],
          ),
        ),
      ],
    );
  }

  String get _quietHours {
    final set = widget.account.settings['quietHours'] as Map?;
    return '${_clock((set?['from'] ?? 23) as int)} to ${_clock((set?['to'] ?? 7) as int)}';
  }
}
