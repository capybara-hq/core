#!/usr/bin/perl
# No command delegation. The archive, engine and signature are synthetic fixtures.
use strict;
use warnings;
use JSON::PP;

my $home=$ENV{HOME};
my $failure=$ENV{FAULT}//'';
my $action=join(' ',@ARGV);
my $tool=$0;
$tool=~s{.*/}{};
open my $log,'>>',"$home/log" or die;
print $log "$tool $action\n";
close $log;
sub read_json {
    open my $fh,'<',"$home/$_[0]" or die;
    local $/;
    return decode_json(<$fh>);
}
sub respond {print encode_json($_[0]);exit 0}
sub mark {open my $fh,'>',"$home/$_[0]" or die}
if ($tool eq 'curl') {
    exit 1 if $failure eq 'offline';
    if ($ARGV[-1] =~ m{/personal\.json$}) {
        my $release=read_json('personal.json');
        $release->{version}='0.0.0' if $failure eq 'version';
        $release->{platforms}{arm64}{identity}{entry}='bad' if $failure eq 'identity';
        open my $fh,'>',$ARGV[-2] or die;
        print $fh encode_json($release);
    } elsif ($ARGV[-1] =~ m{/personal.sigstore.json$}) {
        open my $fh,'>',$ARGV[-2] or die;
        print $fh 'synthetic';
    } elsif ($ARGV[-1] ne 'http://127.0.0.1:3080/setup' || $failure eq 'web') {exit 1}
    exit 0;
}
if ($tool eq 'uuidgen') {print "00000000-0000-4000-8000-000000000000";exit}
if ($tool eq 'openssl' && $failure =~ /^provision(-interrupt)?$/ && $action eq 'rand -hex 24') {
    mark('keygen-failed');
    kill 'TERM',getppid() if $failure eq 'provision-interrupt';
    exit 1;
}
if ($tool eq 'openssl') {print "synthetic-private-value";exit}
if ($tool eq 'git') {print '2'x40;exit}
die unless $tool eq 'docker';
if ($action =~ /^context inspect/ && $failure eq 'timeout') {mark('waiting');select undef,undef,undef,undef;exit 1}
if ($action =~ /^context inspect/) {print $failure eq 'remote'?'ssh://invalid':'unix:///var/run/docker.sock';exit}
die unless $ENV{DOCKER_HOST} eq 'unix:///var/run/docker.sock';
if ($action =~ /^info /) {print $action =~ /Architecture/ ? 'linux/aarch64' : $failure eq 'engine'?'other':'fixture';exit}
if ($action =~ /^run /) {
    die unless $action =~ m{--network none .*gcr.io/projectsigstore/cosign\@sha256:[a-f0-9]{64} verify-blob --bundle /proof/personal.sigstore.json};
    die unless $action =~ m{--certificate-identity https://github.com/capybara-hq/core/\.github/workflows/release.yml\@refs/heads/main --certificate-oidc-issuer https://token.actions.githubusercontent.com --certificate-github-workflow-repository capybara-hq/core --certificate-github-workflow-ref refs/heads/main --certificate-github-workflow-sha 1{40} /proof/personal.json$};
    exit($failure eq 'signature'?1:0);
}
if ($action eq 'compose version') {exit}
my $direct=$ENV{CAPYBARA_DIRECT_CHAT}//'false';
if ($action =~ /^compose .* config --format json$/) {
    my $model=read_json("model");
    for my $name (qw(init api worker gateway)) {
        $model->{services}{$name}{environment}{CAPYBARA_DIRECT_CHAT}=$direct;
    }
    respond($model);
}
if ($action =~ /^compose .* create /) {
    die unless $ENV{PERSONAL_MASTER} eq 'synthetic-private-value';
    if ($failure eq 'partial') {mark('volumes');mark('removed-capybara-personal_valkeydata');exit 1}
    open my $flag,'>',"$home/direct" or die;
    print $flag $direct;
    close $flag;
    mark('up');unlink glob("$home/removed-*");unlink "$home/stopped";
    exit;
}
# Like Compose 5.8.1: secrets are copied into a container when Compose starts it, and
# starting with dependencies runs a completed job again.
if ($action =~ /^compose .* up (.*)/) {
    my $options=$1;
    die unless $ENV{PERSONAL_MASTER} eq 'synthetic-private-value';
    die unless $options =~ /^-d --no-deps --no-recreate --no-build --pull never [a-z]/;
    if ($failure eq 'interrupt') {
        mark('interrupted');
        kill 'TERM',getppid();
        exit 1;
    }
    exit;
}
my $fixture=read_json('inspect');
my $present=-f "$home/up";
my $stopped=-f "$home/stopped";
for my $c (values %{$fixture->{container}}) {
    if ($present) {
        open my $flag,'<',"$home/direct" or die;
        my $saved=<$flag>;
        $saved='TRUE' if $failure eq 'invalid-old';
        for (@{$c->{Config}{Env}}) {
            s/^CAPYBARA_DIRECT_CHAT=.*/CAPYBARA_DIRECT_CHAT=$saved/;
            s/^CAPYBARA_DB__RLS=.*/CAPYBARA_DB__RLS=off/ if $failure eq 'other-env';
        }
    }
    $c->{State}{Running}=JSON::PP::false if $stopped;
    $c->{State}{Status}='created' if $failure eq 'unstarted';
    $c->{Config}{Labels}{'dev.capybara.personal'}='foreign' if $failure eq 'foreign';
    if ($failure eq 'shared' || $failure eq 'substituted') {
        for my $mount (@{$c->{Mounts}}) {
            next unless $mount->{Destination} eq '/var/lib/capybara/plugins';
            $mount->{Name} = $failure eq 'shared' ? 'a' x 64 : 'other';
        }
    }
    next unless $c->{Name} =~ /store-api-control/;
    $c->{Config}{Cmd}[0]='bad' if $failure eq 'command';

}
if ($action =~ /^ps /) {
    print join("\n",keys %{$fixture->{container}}) if $present;
    exit;
}
if ($action =~ /^(volume|network) ls /) {
    my $kind=$1;
    my @keys=keys %{$fixture->{$kind}};
    @keys=grep {!/pgdata/} @keys if $failure eq 'missing';
    @keys=grep {!-e "$home/removed-$_"} @keys;
    print join("\n",@keys) if $present || -e "$home/volumes";
    exit;
}
if ($action =~ /^(volume|network|container|image) inspect /) {
    my $kind=shift;
    shift;
    respond([map {$fixture->{$kind}{$_} // die} @ARGV]);
}
if ($action =~ /^stop /) {mark('stopped');exit}
if ($action =~ /^container rm /) {unlink "$home/up";mark('volumes');exit}
if ($action =~ /^volume rm (.*)/) {mark("removed-$1");exit}
if ($action =~ /^wait /) {print '0';exit}
if ($action =~ /^exec /) {exit}
die;
