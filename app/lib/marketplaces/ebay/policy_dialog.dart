import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../../core/api.dart';
import '../../core/errors.dart';
import '../../core/format.dart';
import '../../widgets/dialogs.dart';
import '../../widgets/money_field.dart';

enum PolicyKind {
  shipping('shipping'),
  payment('payment'),
  returns('return');

  const PolicyKind(this.word);
  final String word;

  List<EbayPolicy> of(EbayPolicies all) => switch (this) {
    shipping => all.shipping,
    payment => all.payment,
    returns => all.returns,
  };

  List<EbayPolicyDraft> readyMade(EbayPolicies all) => switch (this) {
    shipping => all.suggestions.shipping,
    payment => all.suggestions.payment,
    returns => all.suggestions.returns,
  };
}

/// What a policy says, in a line. Null: it has settings OpenVend doesn't know.
String? describePolicy(EbayPolicy policy, EbayPolicies all) {
  if (policy.shipping case final s?) {
    final cost = switch (s.cost) {
      EbayShippingTermsCost.free => 'Free shipping',
      EbayShippingTermsCost.flat => 'Buyer pays ${money(s.priceCents, all.currency)}',
      _ => 'Buyer pays by weight',
    };
    final service = all.services.where((x) => x.code == s.service).firstOrNull?.name ?? s.service;
    return '$cost, $service, sent ${_sentWithin(s.handlingDays).toLowerCase()}';
  }
  if (policy.returns case final r?) {
    if (r.days == 0) return 'No returns';
    return '${r.days} days, ${r.paidBy == EbayReturnTermsPaidBy.seller ? 'free for buyers' : 'buyer pays to send it back'}';
  }
  if (policy.payment case final p?) return p.immediate ? 'Buyers pay right away' : 'Buyers can pay later';
  return null;
}

String _sentWithin(int days) => switch (days) {
  0 => 'The same day',
  1 => 'Within 1 business day',
  _ => 'Within $days business days',
};

/// Add a policy to the seller's eBay account, starting from [from], or change [policy].
/// Returns what it says now, or null when closed.
Future<EbayPolicy?> showPolicyDialog(
  BuildContext context, {
  required String accountId,
  required PolicyKind kind,
  required EbayPolicies all,
  EbayPolicyDraft? from,
  EbayPolicy? policy,
}) => showDialog<EbayPolicy>(
  context: context,
  builder: (_) => _PolicyDialog(accountId: accountId, kind: kind, all: all, from: from, policy: policy),
);

enum _Cost {
  free('You (free shipping)'),
  flat('Buyer, a flat rate'),
  calculated('Buyer, by weight');

  const _Cost(this.label);
  final String label;
}

class _PolicyDialog extends ConsumerStatefulWidget {
  const _PolicyDialog({required this.accountId, required this.kind, required this.all, this.from, this.policy});
  final String accountId;
  final PolicyKind kind;
  final EbayPolicies all;
  final EbayPolicyDraft? from;
  final EbayPolicy? policy;

  @override
  ConsumerState<_PolicyDialog> createState() => _PolicyDialogState();
}

class _PolicyDialogState extends ConsumerState<_PolicyDialog> {
  late final _name = TextEditingController(text: widget.from?.name);

  late final _shipping = widget.policy?.shipping ?? widget.from?.shipping;
  late _Cost _cost = _Cost.values.asNameMap()[_shipping?.cost.toJson()] ?? _Cost.free;
  late String? _service = _shipping?.service;
  late final _price = TextEditingController(text: centsToInput(_shipping?.priceCents));
  late int _handlingDays = _shipping?.handlingDays ?? 2;

  late final _returns = widget.policy?.returns ?? widget.from?.returns;
  late int _days = _returns?.days ?? 30;
  late bool _sellerPays = _returns?.paidBy == EbayReturnTermsPaidBy.seller;

  late bool _immediate = (widget.policy?.payment ?? widget.from?.payment)?.immediate ?? true;

  @override
  void dispose() {
    _name.dispose();
    _price.dispose();
    super.dispose();
  }

  Map<String, Object?> _terms() => switch (widget.kind) {
    PolicyKind.shipping => {
      'cost': _cost.name,
      'service': _service,
      'priceCents': _cost == _Cost.flat ? parseCents(_price.text) : null,
      'handlingDays': _handlingDays,
    },
    PolicyKind.returns => {'days': _days, 'paidBy': _sellerPays ? 'seller' : 'buyer'},
    PolicyKind.payment => {'immediate': _immediate},
  };

  Future<EbayPolicy> _submit() {
    if (widget.kind == PolicyKind.shipping && _cost == _Cost.flat && parseCents(_price.text) == 0) {
      throw const UserError('For a price of 0, choose free shipping.');
    }
    final policy = widget.policy;
    final body = EbayPolicyDraftInput.fromJson({'name': policy?.name ?? _name.text.trim(), widget.kind.name: _terms()});
    final ebay = ref.read(apiProvider).ebay;
    if (policy == null) return ebay.createEbayPolicy(id: widget.accountId, body: body);
    return ebay.updateEbayPolicy(
      id: widget.accountId,
      policyId: policy.id,
      body: UpdateEbayPolicyRequest(before: EbayPolicyDraftInput.fromJson(policy.toJson()..remove('id')), after: body),
    );
  }

  Widget _choice<T>(String label, T? value, Map<T, String> options, void Function(T) set, {Key? key}) =>
      DropdownButtonFormField<T>(
        key: key,
        initialValue: value,
        isExpanded: true,
        decoration: InputDecoration(labelText: label),
        items: [for (final MapEntry(:key, :value) in options.entries) DropdownMenuItem(value: key, child: Text(value))],
        validator: (v) => v == null ? 'Choose one' : null,
        onChanged: (v) => setState(() => set(v as T)),
      );

  Map<String, String> get _services => {
    for (final s in widget.all.services)
      if (_cost == _Cost.calculated ? s.calculated : s.flat) s.code: s.name,
  };

  List<Widget> _shippingFields() {
    final services = _services;
    // One eBay no longer offers stays as long as nobody chooses another.
    if (_shipping?.service case final before? when _cost.name == _shipping!.cost.toJson()) {
      services.putIfAbsent(before, () => before);
    }
    return [
      _choice('Who pays for shipping', _cost, {for (final c in _Cost.values) c: c.label}, (c) {
        _cost = c;
        if (!_services.containsKey(_service)) _service = null;
      }),
      if (_cost == _Cost.flat) MoneyField(_price, 'Shipping price', currency: widget.all.currency, required: true),
      if (_cost == _Cost.calculated) const Text('Every item needs its weight, under eBay details.'),
      if (services.isEmpty)
        const ErrorNote("eBay's list of shipping services didn't load. Close this and tap Refresh.")
      else
        _choice('Shipping service', _service, services, (s) => _service = s, key: ValueKey(_cost)),
      _choice('Sent', _handlingDays, {
        for (final d in {0, 1, 2, 3, 4, 5, _handlingDays}.toList()..sort()) d: _sentWithin(d),
      }, (d) => _handlingDays = d),
    ];
  }

  List<Widget> _returnFields() => [
    _choice('Returns', _days, {
      for (final d in {0, 30, 60, _days}.toList()..sort()) d: d == 0 ? 'No returns' : 'Within $d days',
    }, (d) => _days = d),
    if (_days > 0)
      _choice('Who pays to send it back', _sellerPays, {
        false: 'Buyer',
        true: 'You (free returns)',
      }, (v) => _sellerPays = v),
  ];

  @override
  Widget build(BuildContext context) {
    final policy = widget.policy;
    return FormDialog<EbayPolicy>(
      title: policy?.name ?? 'New ${widget.kind.word} policy',
      submitLabel: policy == null ? 'Add to eBay' : 'Save on eBay',
      onSubmit: _submit,
      children: [
        if (policy == null)
          Field(
            _name,
            'Name',
            required: true,
            help: 'Only you see it.',
            validator: (v) => v.length > 64 ? 'Use at most 64 characters' : null,
          )
        else
          const Text('Live eBay listings that use this policy change too.'),
        ...switch (widget.kind) {
          PolicyKind.shipping => _shippingFields(),
          PolicyKind.returns => _returnFields(),
          PolicyKind.payment => [
            SwitchListTile(
              contentPadding: EdgeInsets.zero,
              title: const Text('Buyers pay right away'),
              value: _immediate,
              onChanged: (v) => setState(() => _immediate = v),
            ),
          ],
        },
      ],
    );
  }
}
