import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../core/api.dart';
import '../../core/errors.dart';
import '../../theme.dart';
import '../../widgets/dialogs.dart';
import '../../widgets/states.dart';
import '../special.dart';
import 'policy_dialog.dart';

final ebayPoliciesProvider = FutureProvider.autoDispose.family<EbayPolicies, String>(
  (ref, accountId) => ref.watch(apiProvider).ebay.listEbayPolicies(id: accountId),
);

/// eBay wants every listing to name the seller's own policies, and where the item ships from.
class EbayPolicySettings implements ExtraSettings {
  EbayPolicySettings(this.account);
  final Account account;

  late final _saved = account.settings['ebay'] as Map?;

  /// Someone started on the policies. Until then the page saves without them, as listing starts switched on.
  late bool _needed = _saved != null;
  late String? _shipping = _saved?['shippingPolicyId'] as String?;
  late String? _payment = _saved?['paymentPolicyId'] as String?;
  late String? _returns = _saved?['returnPolicyId'] as String?;
  late final _postalCode = TextEditingController(text: _saved?['postalCode'] as String?);

  @override
  void expect() => _needed = true;

  @override
  Widget build(VoidCallback onEdited) => _Policies(this, onEdited);

  @override
  Map<String, Object?>? toSave() => switch ((_shipping, _payment, _returns, _postalCode.text.trim())) {
    (final shipping?, final payment?, final returns?, final postalCode) when postalCode.isNotEmpty => {
      'ebay': {
        'shippingPolicyId': shipping,
        'paymentPolicyId': payment,
        'returnPolicyId': returns,
        'postalCode': postalCode,
      },
    },
    _ => null,
  };

  @override
  void dispose() => _postalCode.dispose();
}

class _Policies extends ConsumerStatefulWidget {
  const _Policies(this.values, this.onEdited);
  final EbayPolicySettings values;
  final VoidCallback onEdited;

  @override
  ConsumerState<_Policies> createState() => _PoliciesState();
}

class _PoliciesState extends ConsumerState<_Policies> {
  /// Added or changed here. eBay's own list can lag behind.
  final _touched = <String, EbayPolicy>{};

  /// The ids of the policies in eBay's list.
  Set<String> _listed = {};

  /// Counts up to put a menu back when what was picked in it didn't happen.
  int _round = 0;

  void _refresh() {
    // What was added stays: eBay's list may not have it yet.
    _touched.removeWhere((id, _) => _listed.contains(id));
    ref.invalidate(ebayPoliciesProvider(widget.values.account.id));
  }

  Future<void> _open(
    EbayPolicies all,
    PolicyKind kind,
    void Function(String?) set, {
    EbayPolicyDraft? from,
    EbayPolicy? policy,
  }) async {
    final result = await showPolicyDialog(
      context,
      accountId: widget.values.account.id,
      kind: kind,
      all: all,
      from: from,
      policy: policy,
    );
    if (!mounted) return;
    setState(() {
      _round++;
      if (result == null) return;
      _touched[result.id] = result;
      if (policy == null) {
        widget.values._needed = true;
        set(result.id);
      }
    });
    if (result != null && policy == null) widget.onEdited();
  }

  @override
  Widget build(BuildContext context) {
    final values = widget.values;
    final policies = ref.watch(ebayPoliciesProvider(values.account.id));
    return switch (policies) {
      AsyncValue(:final error?) when !policies.isLoading => Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        spacing: 12,
        children: [
          ErrorNote(errorText(error)),
          OutlinedButton(onPressed: _refresh, child: const Text('Try again')),
        ],
      ),
      AsyncValue(value: final p?) when !policies.isLoading => _choices(p),
      _ => const LoadingState(),
    };
  }

  Widget _choices(EbayPolicies p) {
    final values = widget.values;
    _listed = {
      for (final kind in PolicyKind.values)
        for (final policy in kind.of(p)) policy.id,
    };
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      spacing: 16,
      children: [
        if (!p.available && _touched.isEmpty)
          const Text('Your first policy switches on business policies in your eBay account.'),
        _policy('Shipping policy', p, PolicyKind.shipping, values._shipping, (v) => values._shipping = v),
        _policy('Payment policy', p, PolicyKind.payment, values._payment, (v) => values._payment = v),
        _policy('Return policy', p, PolicyKind.returns, values._returns, (v) => values._returns = v),
        Wrap(
          spacing: 8,
          children: [
            TextButton.icon(
              onPressed: () => _manage(p),
              icon: const Icon(Icons.open_in_new, size: 18),
              label: const Text('Policies on eBay'),
            ),
            TextButton(onPressed: _refresh, child: const Text('Refresh')),
          ],
        ),
        Field(
          values._postalCode,
          'ZIP code',
          required: values._needed,
          help: 'Where your items ship from. Buyers only see the town.',
          validator: (v) => v.length < 2 || v.length > 12 ? 'Enter a ZIP code' : null,
        ),
      ],
    );
  }

  void _manage(EbayPolicies all) => launchUrl(Uri.parse(all.manageUrl));

  Widget _policy(String label, EbayPolicies all, PolicyKind kind, String? value, void Function(String?) set) {
    final listed = kind.of(all);
    final policies = [
      for (final p in listed) _touched[p.id] ?? p,
      for (final p in _touched.values)
        if (_kindOf(p) == kind && !listed.any((x) => x.id == p.id)) p,
    ];
    final readyMade = [
      for (final d in kind.readyMade(all))
        if (!policies.any((p) => p.name == d.name)) d,
    ];
    final known = policies.any((p) => p.id == value) ? value : null;
    // With only one, there is nothing to choose.
    final chosen = known ?? (value == null && policies.length == 1 ? policies.single.id : null);
    if (value == null && chosen != null) set(chosen);
    final policy = policies.where((p) => p.id == chosen).firstOrNull;
    final about = policy == null ? null : describePolicy(policy, all);
    final muted = context.text.labelMedium?.copyWith(color: context.colors.onSurfaceVariant);
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      spacing: 4,
      children: [
        Expanded(
          child: DropdownButtonFormField<Object>(
            key: ValueKey((chosen, _round)),
            initialValue: chosen,
            isExpanded: true,
            decoration: InputDecoration(labelText: label, helperText: about, helperMaxLines: 3),
            items: [
              for (final p in policies) DropdownMenuItem(value: p.id, child: Text(p.name)),
              if (readyMade.isNotEmpty)
                DropdownMenuItem(
                  value: _readyMade,
                  enabled: false,
                  child: Text('Ready-made', style: muted),
                ),
              for (final d in readyMade)
                DropdownMenuItem(
                  value: d,
                  child: Row(
                    spacing: 8,
                    children: [
                      const Icon(Icons.add, size: 18),
                      Expanded(child: Text(d.name)),
                    ],
                  ),
                ),
              const DropdownMenuItem(
                value: _new,
                child: Row(spacing: 8, children: [Icon(Icons.edit_outlined, size: 18), Text('Make your own')]),
              ),
            ],
            validator: (v) => v == null && (widget.values._needed || widget.values._postalCode.text.trim().isNotEmpty)
                ? 'Choose one'
                : null,
            onChanged: (v) {
              if (v is EbayPolicyDraft || v == _new) {
                _open(all, kind, set, from: v is EbayPolicyDraft ? v : null);
                return;
              }
              setState(() {
                widget.values._needed = true;
                set(v as String?);
              });
              widget.onEdited();
            },
          ),
        ),
        if (policy != null)
          Padding(
            padding: const EdgeInsets.only(top: 4),
            child: about == null
                ? IconButton(
                    tooltip: 'Change on eBay',
                    onPressed: () => _manage(all),
                    icon: const Icon(Icons.open_in_new),
                  )
                : IconButton(
                    tooltip: 'Change ${kind.word} policy',
                    onPressed: () => _open(all, kind, set, policy: policy),
                    icon: const Icon(Icons.edit_outlined),
                  ),
          ),
      ],
    );
  }

  static const _new = #newPolicy;
  static const _readyMade = #readyMade;

  static PolicyKind _kindOf(EbayPolicy p) => p.shipping != null
      ? PolicyKind.shipping
      : p.payment != null
      ? PolicyKind.payment
      : PolicyKind.returns;
}
