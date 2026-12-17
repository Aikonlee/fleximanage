# flexiManage v6.6.0

The footer, login and registration pages now show the product version alongside
the build revision. The release includes a metadata generator that verifies the
signed APT index and the pinned agent package before producing the device feed.

The signed component release targets agent 6.6.7-2, router 6.6.7, VPP 26.02-rc0,
FRR 10.3 and EdgeUI 1.13.11. The product and component versions are independent.

Publishing this milestone does not authorize device upgrades. Deployment policy
controls automatic upgrades and must fail closed. Keep them disabled unless the
policy explicitly enables them.
